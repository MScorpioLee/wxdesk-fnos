import Darwin
import Foundation
import NetFS

// No user-selected volume is passed to this adapter. A mount has a fresh
// private target, a random server-side DAV path and a kernel filesystem ID.
struct DAVVolume: Equatable {
    let first: Int32
    let second: Int32
    let readOnly: Bool

    static func matches(_ name:String, remote:URL) -> Bool {
        guard let source=URLComponents(string:name),
              source.scheme == "https", source.host?.lowercased() == remote.host?.lowercased(),
              (source.port ?? 443) == (remote.port ?? 443),
              source.user == nil || source.user == "wxdesk", source.password == nil,
              source.query == nil, source.fragment == nil else {return false}
        return [remote.path,remote.path + "/"].contains(source.percentEncodedPath)
    }

    // Query the kernel's cached mount table. A stat on an offline DAV volume
    // could block the UI indefinitely. Never retain system mount URLs.
    static func find(_ root: URL, _ remote: URL) -> Self? {
        var table: UnsafeMutablePointer<statfs>?
        let count = getmntinfo_r_np(&table, MNT_NOWAIT)
        guard count > 0, let table else { return nil }
        defer { free(table) }
        func string<T>(_ field: T) -> String {
            withUnsafeBytes(of: field) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        }
        for index in 0..<Int(count) {
            let row = table[index]
            guard string(row.f_mntonname) == root.path else { continue }
            guard row.f_owner == getuid(), ["webdav", "webdavfs"].contains(string(row.f_fstypename)),
                  matches(string(row.f_mntfromname),remote:remote) else { return nil }
            return Self(first:row.f_fsid.val.0, second:row.f_fsid.val.1,
                        readOnly:row.f_flags & UInt32(MNT_RDONLY) != 0)
        }
        return nil
    }
}

struct DAVMountSystem {
    typealias Reply = (Bool,[String]) -> Void
    typealias Cancel = () -> Void
    // The start function and its reply run on the same private serial queue.
    let start: (URL,URL,String,DispatchQueue,@escaping Reply) -> Cancel?
    let lookup: (URL,URL) -> DAVVolume?
    let eject: (URL,@escaping () -> Void) -> Void
    let timeout: TimeInterval

    static let live = DAVMountSystem(start: { remote,point,password,queue,reply in
        let options = NSMutableDictionary(dictionary:[
            kNAUIOptionKey:kNAUIOptionNoUI, kNetFSForceNewSessionKey:true, kNetFSNoUserPreferencesKey:true
        ])
        let flags = MNT_RDONLY | MNT_NOEXEC | MNT_NOSUID | MNT_NODEV | MNT_QUARANTINE | MNT_DONTBROWSE
        let mount = NSMutableDictionary(dictionary:[
            kNetFSMountFlagsKey:flags, kNetFSMountAtMountDirKey:true, kNetFSSoftMountKey:true
        ])
        var request: AsyncRequestID?
        let status = NetFSMountURLAsync(remote as CFURL, point as CFURL, "wxdesk" as CFString,
                                        password as CFString, options, mount, &request, queue) { result,_,paths in
            // Only the system return code, never the endpoint or credentials.
            UserDefaults.standard.set(Int(result),forKey:"lastNetFSStatus")
            reply(result == 0, paths as? [String] ?? [])
        }
        UserDefaults.standard.set(Int(status),forKey:"lastNetFSStart")
        guard status == 0 else { return nil }
        return { if let request { _ = NetFSMountURLCancel(request) } }
    }, lookup: DAVVolume.find, eject: { root,done in
        FileManager.default.unmountVolume(at:root,options:.withoutUI) { _ in done() }
    }, timeout:15)
}

private struct DAVTarget {
    let parent: URL
    let root: URL
    private let parentID: stat
    private let emptyID: stat

    init?() {
        let base = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
            .appendingPathComponent("wxdesk-dav-" + UUID().uuidString,isDirectory:true)
        let point = base.appendingPathComponent("attachments",isDirectory:true)
        var holder = stat(), empty = stat()
        guard mkdir(base.path,0o700) == 0 else { return nil }
        guard lstat(base.path,&holder) == 0, holder.st_uid == getuid(),
              holder.st_mode & (S_IFMT | 0o077) == S_IFDIR,
              mkdir(point.path,0o700) == 0, lstat(point.path,&empty) == 0 else {
            _ = rmdir(base.path)
            return nil
        }
        parent=base;root=point;parentID=holder;emptyID=empty
    }
    var intact: Bool {
        var now=stat()
        return lstat(parent.path,&now)==0 && now.st_uid==getuid() && now.st_mode & (S_IFMT | 0o077)==S_IFDIR &&
            now.st_dev==parentID.st_dev && now.st_ino==parentID.st_ino
    }
    func clearEmpty() {
        // Never recursively remove a directory which might be a mounted share.
        var now=stat()
        guard intact else {return}
        if lstat(root.path,&now)==0 && now.st_dev==emptyID.st_dev && now.st_ino==emptyID.st_ino {
            _ = rmdir(root.path)
        }
        _ = rmdir(parent.path)
    }
}

private struct DAVLease {
    let target: DAVTarget
    let remote: URL
    let volume: DAVVolume
    let system: DAVMountSystem
    var current: Bool { target.intact && system.lookup(target.root,remote)==volume }
}

// The completion, timeout, task cancellation and shutdown race on one queue.
// NetFS does not send a callback for successfully cancelled requests.
private final class DAVAttempt: @unchecked Sendable {
    let remote: URL
    private let system: DAVMountSystem
    private let queue = DispatchQueue(label:"wxdesk.dav",qos:.utility)
    private let finished = DispatchGroup()
    private var target: DAVTarget?
    private var lease: DAVLease?
    private var stopped = false
    private var cancel: DAVMountSystem.Cancel?
    private var reply: CheckedContinuation<DAVLease?,Never>?

    init(_ remote: URL, _ system: DAVMountSystem) {
        self.remote=remote;self.system=system;finished.enter()
    }
    func attach(_ password: String) async -> DAVLease? {
        await withCheckedContinuation { completion in
            queue.async { [self] in
                guard !self.stopped else { return completion.resume(returning:nil) }
                self.reply=completion
                guard let target=DAVTarget() else {return self.stopNow()}
                self.target=target
                self.cancel=self.system.start(self.remote,target.root,password,self.queue) { ok,paths in
                    guard !self.stopped else {return}
                    self.cancel=nil
                    guard ok,paths.count==1,[target.root.path,target.root.path + "/"].contains(paths[0]),
                          target.intact,let volume=self.system.lookup(target.root,self.remote)
                    else {return self.stopNow()}
                    self.lease=DAVLease(target:target,remote:self.remote,volume:volume,system:self.system)
                    guard volume.readOnly else {return self.stopNow()}
                    self.reply?.resume(returning:self.lease)
                    self.reply=nil
                }
                guard self.cancel != nil else {return self.stopNow()}
                self.queue.asyncAfter(deadline:.now()+self.system.timeout) { [weak self] in
                    if self?.reply != nil { self?.stopNow() }
                }
            }
        }
    }
    func stop() {queue.async {self.stopNow()}}
    func waitForStop() async {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos:.utility).async {
                _ = self.finished.wait(timeout:.now()+3)
                continuation.resume()
            }
        }
    }
    private func stopNow() {
        guard !stopped else {return}
        stopped=true
        let pending=cancel
        pending?();cancel=nil
        reply?.resume(returning:nil);reply=nil
        guard let target else {return finished.leave()}
        // A mount may already exist when cancellation wins the callback race.
        // Only this private directory AND the exact DAV path can be adopted.
        if pending != nil,lease==nil,target.intact,let volume=system.lookup(target.root,remote) {
            lease=DAVLease(target:target,remote:remote,volume:volume,system:system)
        }
        remove(attempt:0)
    }
    private func remove(attempt:Int) {
        guard let lease else {target?.clearEmpty();return finished.leave()}
        guard lease.current else {
            if system.lookup(lease.target.root,remote)==nil {target?.clearEmpty()}
            return finished.leave()
        }
        // An external document viewer may still be reading the file. Never
        // force a detach. Retry while the app lives, rechecking the original
        // mount identity each time. The application quit wait stays bounded.
        let delays:[TimeInterval]=[0.05,0.25,1,3,10,30]
        system.eject(lease.target.root) {
            self.queue.asyncAfter(deadline:.now() + delays[attempt]) {
                self.remove(attempt:min(attempt+1,delays.count-1))
            }
        }
    }
}

@MainActor final class AutoMount {
    private let server: Endpoint
    private let system: DAVMountSystem
    private var active: DAVAttempt?
    private var lease: DAVLease?
    var root: URL? {isMounted ? lease?.target.root : nil}
    var isMounted: Bool {
        guard let lease else {return false}
        guard lease.current else {unmount();return false}
        return true
    }

    init(server:Endpoint) {self.server=server;system = .live}
    #if WXDESK_MOUNT_TEST
    init(server:Endpoint,system:DAVMountSystem) {self.server=server;self.system=system}
    #endif
    deinit {active?.stop()}

    func mount(_ url:URL,password:String) async -> Bool {
        guard !Task.isCancelled,!server.isLANHTTP,url.baseURL==nil,server.permits(url),
              let parts=URLComponents(url:url,resolvingAgainstBaseURL:false),
              parts.percentEncodedPath.range(of:"^/app/wxdesk/dav/[0-9a-f]{32}/$",options:.regularExpression) != nil,
              url.absoluteString==server.origin+parts.percentEncodedPath,
              password.utf8.count==64,password.utf8.allSatisfy({(48...57).contains($0) || (97...102).contains($0)})
        else {return false}
        let previous=active
        unmount()
        let operation=DAVAttempt(url,system)
        active=operation
        let result=await withTaskCancellationHandler {
            await previous?.waitForStop()
            return await operation.attach(password)
        } onCancel: {operation.stop()}
        guard active===operation,!Task.isCancelled,let result,result.current else {
            operation.stop()
            if active===operation {active=nil}
            return false
        }
        lease=result
        return true
    }

    func unmount() {
        lease=nil
        active?.stop();active=nil
    }
    func unmountAndWait() async {
        let pending=active
        unmount()
        await pending?.waitForStop()
    }
}
