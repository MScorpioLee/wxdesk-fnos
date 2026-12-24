#if WXDESK_MOUNT_TEST
import Foundation

// No SDK mount or unmount function is called. All "volumes" below are
// in-memory records. Each directory is a fresh empty test-only target.
private final class MountProbe: @unchecked Sendable {
    enum Mode { case ok, writable, foreign, timeout, pending, busy }
    private let lock=NSLock()
    private var volumes=[String:DAVVolume]()
    private var seen=[String]()
    private var removed=[String]()
    private var cancellations=0
    private var busyOnce=true
    private let mode:Mode
    init(_ mode:Mode = .ok){self.mode=mode}
    var started:[String]{lock.withLock {seen}}
    var ejected:[String]{lock.withLock {removed}}
    var cancelled:Int{lock.withLock {cancellations}}
    func replace(_ root:URL) {
        lock.withLock {volumes[root.path]=DAVVolume(first:101,second:202,readOnly:true)}
    }
    func driver()->DAVMountSystem {
        DAVMountSystem(start:{ remote,point,_,queue,reply in
            precondition(remote.user==nil && remote.password==nil && remote.query==nil && remote.fragment==nil)
            let parent=point.deletingLastPathComponent()
            precondition(parent.lastPathComponent.hasPrefix("wxdesk-dav-"))
            precondition(parent.deletingLastPathComponent().path==FileManager.default.temporaryDirectory.resolvingSymlinksInPath().path)
            precondition((try? FileManager.default.attributesOfItem(atPath:parent.path)[.posixPermissions] as? Int)==0o700)
            self.lock.withLock {
                self.seen.append(point.path)
                if self.mode != .foreign && self.mode != .timeout {
                    self.volumes[point.path]=DAVVolume(first:1,second:Int32(self.seen.count),readOnly:self.mode != .writable)
                }
            }
            switch self.mode {
            case .timeout,.pending: break
            case .foreign: queue.async {reply(true,["/Volumes/synthetic-existing-share"])}
            case .ok,.writable,.busy: queue.async {reply(true,[point.path])}
            }
            return { self.lock.withLock { self.cancellations += 1 } }
        }, lookup:{ point,_ in
            self.lock.withLock {self.volumes[point.path]}
        }, eject:{ point,done in
            self.lock.withLock {
                if self.mode == .busy && self.busyOnce {self.busyOnce=false;return}
                precondition(self.volumes.removeValue(forKey:point.path)?.first==1)
                self.removed.append(point.path)
            }
            done()
        }, timeout:mode == .timeout ? 0.05 : 5)
    }
}

@main struct AutoMountTests {
    @MainActor static func main() async throws {
        let server=try Endpoint("https://host.invalid:8888")
        let path="/app/wxdesk/dav/"+String(repeating:"a",count:32)+"/"
        let valid=URL(string:server.origin+path)!
        let secret=String(repeating:"f",count:64)
        let probe=MountProbe()
        let mount=AutoMount(server:server,system:probe.driver())
        let inputs=[
            "https://other.invalid:8888"+path,"http://host.invalid:8888"+path,
            "https://host.invalid"+path,"https://name@host.invalid:8888"+path,
            "https://name:fixture@host.invalid:8888"+path,server.origin+path+"?value=test",
            server.origin+path+"#abc",server.origin+path+"child",server.origin+String(path.dropLast()),
            server.origin+path.uppercased(),server.origin+"/app/wxdesk/dav/%2e%2e/"
        ]
        for input in inputs {
            let ok=await mount.mount(URL(string:input)!,password:secret)
            precondition(!ok)
        }
        for bad in ["",String(secret.dropLast()),secret+"a",secret.uppercased(),String(secret.dropLast())+"\n"] {
            let ok=await mount.mount(valid,password:bad)
            precondition(!ok)
        }
        precondition(probe.started.isEmpty && !mount.isMounted && mount.root==nil)
        precondition(DAVVolume.matches(valid.absoluteString,remote:valid))
        precondition(DAVVolume.matches("https://wxdesk@host.invalid:8888"+path,remote:valid))
        precondition(!DAVVolume.matches("https://host.invalid:8889"+path,remote:valid))
        precondition(!DAVVolume.matches("https://other.invalid:8888"+path,remote:valid))
        precondition(!DAVVolume.matches(server.origin+path+"other",remote:valid))
        let ok=await mount.mount(valid,password:secret)
        precondition(ok && mount.isMounted && mount.root?.path==probe.started.first)
        let repeated=await mount.mount(valid,password:secret)
        precondition(repeated && Set(probe.started).count==2 && probe.ejected.count==1)
        await mount.unmountAndWait()
        mount.unmount()
        precondition(!mount.isMounted && mount.root==nil && probe.ejected==probe.started)
        precondition(!FileManager.default.fileExists(atPath:probe.started[0]))
        let busy=MountProbe(.busy)
        let retry=AutoMount(server:server,system:busy.driver())
        let attachedBusy=await retry.mount(valid,password:secret)
        precondition(attachedBusy)
        await retry.unmountAndWait()
        precondition(busy.started==busy.ejected)

        for mode in [MountProbe.Mode.foreign,.writable,.timeout] {
            let fake=MountProbe(mode)
            let manager=AutoMount(server:server,system:fake.driver())
            let success=await manager.mount(valid,password:secret)
            precondition(!success && !manager.isMounted && manager.root==nil)
            precondition(fake.ejected.count==(mode == .writable ? 1 : 0))
            precondition(fake.cancelled==(mode == .timeout ? 1 : 0))
        }
        let swapped=MountProbe()
        let stale=AutoMount(server:server,system:swapped.driver())
        let attached=await stale.mount(valid,password:secret)
        precondition(attached)
        let first=stale.root!
        swapped.replace(first)
        await stale.unmountAndWait()
        precondition(swapped.ejected.isEmpty)
        // The manager must leave a replacement alone. The test itself owns
        // these two synthetic empty directories.
        try FileManager.default.removeItem(at:first.deletingLastPathComponent())
        for cancelTask in [false,true] {
            let pending=MountProbe(.pending)
            let manager=AutoMount(server:server,system:pending.driver())
            let task=Task { await manager.mount(valid,password:secret) }
            for _ in 0..<200 where pending.started.isEmpty {try await Task.sleep(nanoseconds:5_000_000)}
            precondition(!pending.started.isEmpty)
            if cancelTask {task.cancel()} else {await manager.unmountAndWait()}
            let result=await task.value
            for _ in 0..<200 where pending.ejected.isEmpty {try await Task.sleep(nanoseconds:5_000_000)}
            precondition(!result && pending.cancelled==1 && pending.ejected==pending.started)
            precondition(manager.root==nil && !manager.isMounted)
        }
        print("AutoMount fake-driver tests passed")
    }
}
#endif
