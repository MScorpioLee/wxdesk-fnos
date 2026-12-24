import AppKit
import CryptoKit
import WebKit

// An existing, explicitly selected network directory can reconnect via its
// read-only bookmark. The user owns that volume and we never unmount it.
private final class MountLease: @unchecked Sendable {
    let folder: MountedFolder
    private let scoped: Bool
    init?(_ root: URL) {
        let held = root.startAccessingSecurityScopedResource()
        guard let folder = MountedFolder(root: root) else {
            if held { root.stopAccessingSecurityScopedResource() }
            return nil
        }
        self.folder = folder
        scoped = held
    }
    #if WXDESK_SMOKE
    init(fixture: MountedFolder) { folder = fixture; scoped = false }
    #endif
    deinit { if scoped { folder.root.stopAccessingSecurityScopedResource() } }
    static func restore(_ bookmark: Data, reconnect: Bool = false) -> MountLease? {
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: bookmark,
            options: reconnect ? [.withSecurityScope, .withoutUI] : [.withSecurityScope, .withoutUI, .withoutMounting],
            relativeTo: nil, bookmarkDataIsStale: &stale), !stale else { return nil }
        return MountLease(url)
    }
}

// A disconnected SMB server can block the filesystem worker. Never put those
// operations on the main queue, or let a stalled mount hold up HTTPS fallback.
@MainActor final class MountedAccess {
    private var current: MountLease?
    private var key: String?
    private var lookup: UUID?
    private(set) var generation = 0
    private var bookmark: Data? {
        guard let key, let domain = Bundle.main.bundleIdentifier else { return nil }
        return UserDefaults.standard.persistentDomain(forName:domain)?[key] as? Data
    }
    var configured: Bool { current != nil || bookmark != nil }
    var connected: Bool { current != nil }
    private var restoring = false
    func restoreWhenConnected() {
        guard !restoring,current==nil,let bookmark else{return}
        let ticket=generation
        restoring=true
        Task {
            let access = await Task.detached { MountLease.restore(bookmark,reconnect:true) }.value
            restoring=false
            if ticket==generation,current==nil {current=access}
        }
    }
    func configure(_ grant: DeviceGrant?) {
        if let grant {
            let id = Data((grant.origin+"|"+grant.id).utf8)
            key = "readOnlyAttachments." + SHA256.hash(data:id).map{String(format:"%02x",$0)}.joined()
        }
    }
    func clear() {
        if let key { UserDefaults.standard.removeObject(forKey: key) }
        current = nil
        generation += 1
    }
    func select(_ root: URL) async -> String {
        let ticket = generation
        let access = await Task.detached { MountLease(root) }.value
        guard let access, ticket == generation else {
            return "请选择 Finder 已挂载的 SMB 或 WebDAV 共享中的附件目录。原设置未变。"
        }
        clear()
        current = access
        if let key, let data = try? root.bookmarkData(options: [.withSecurityScope, .securityScopeAllowOnlyReadAccess],
                                                     includingResourceValuesForKeys: nil, relativeTo: nil) {
            UserDefaults.standard.set(data, forKey: key)
            return "已为本机的当前授权记住附件目录。未挂载或校验不符时，自动使用工作台连接。"
        }
        return "本次连接将优先使用此目录。未挂载或校验不符时，自动使用工作台连接。"
    }
    #if WXDESK_SMOKE
    func fixture(_ folder: MountedFolder) { clear(); current = MountLease(fixture: folder) }
    #endif

    private func localMatch(_ uri: String) async -> MountedFolder.Match? {
        let saved = bookmark, live = current, ticket = generation
        guard lookup == nil, live != nil || saved != nil else { return nil }
        let id = UUID()
        lookup = id
        return await withCheckedContinuation { continuation in
            var waiting = true
            let worker = Task.detached(priority:.userInitiated) { () -> (MountLease?,MountedFolder.Match?) in
                if let live, let candidate = live.folder.match(uri) { return (live,candidate) }
                if live == nil, let saved, let lease = MountLease.restore(saved) {
                    return (lease,lease.folder.match(uri))
                }
                return (nil,nil)
            }
            Task {
                let (lease,candidate) = await worker.value
                if self.lookup == id { self.lookup = nil }
                guard waiting else { return }
                waiting = false
                guard ticket == self.generation else { return continuation.resume(returning:nil) }
                if let lease { self.current = lease }
                continuation.resume(returning:candidate)
            }
            Task {
                try? await Task.sleep(nanoseconds:1_800_000_000)
                guard waiting else { return }
                waiting = false
                continuation.resume(returning:nil)
            }
        }
    }

    // The original authenticated service validates the live file selection.
    // Stop reading after comparing the length and first 4 KiB. Never trust a
    // file:/// string on its own, and never upload a local path or local data.
    func verifiedURL(_ uri:String,file:DeskAttachment,view:DeskWebView) async -> URL? {
        let ticket = generation, intent = view.clipboard.generation
        guard file.fingerprint != nil, let server = view.server,
              DeskAttachment(clipboardURI:uri,server:server)?.fingerprint == file.fingerprint,
              let candidate = await localMatch(uri), view.isCurrent, ticket == generation,
              view.clipboard.generation == intent else { return nil }
        let promise = AttachmentPromise(file,view:view)
        do {
            let (request,config) = try await promise.request()
            config.timeoutIntervalForResource = 6
            let session = URLSession(configuration:config,delegate:FileReceiver(),delegateQueue:nil)
            defer { session.invalidateAndCancel() }
            let (bytes,response) = try await session.bytes(for:request)
            defer { bytes.task.cancel() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  http.url == request.url, http.expectedContentLength == candidate.size,
                  http.mimeType == "application/octet-stream",
                  (http.value(forHTTPHeaderField:"Content-Encoding") ?? "identity").lowercased() == "identity"
            else { return nil }
            var reader = bytes.makeAsyncIterator()
            for byte in candidate.prefix {
                guard try await reader.next() == byte else { return nil }
            }
            bytes.task.cancel()
            guard await localMatch(uri) == candidate else { return nil }
            let (current,_) = try await promise.request()
            guard current.value(forHTTPHeaderField:"Cookie") == request.value(forHTTPHeaderField:"Cookie"),
                  view.isCurrent, view.clipboard.generation == intent, ticket == generation else { return nil }
            return candidate.url
        } catch { return nil }
    }
}

extension DeskApp {
    @objc func selectMountedFolder() {
        guard let view = web as? DeskWebView, view.isCurrent, window.attachedSheet == nil else{return}
        let panel = NSOpenPanel()
        panel.title = "选择已挂载的微信附件目录"
        panel.message = "选择当前微信的 msg/file 文件夹，或只共享了该文件夹的挂载点。它通常包含按月份命名的子文件夹。请勿选择整个微信资料目录。"
        panel.prompt = "使用此目录"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = false
        panel.allowsMultipleSelection = false
        panel.resolvesAliases = false
        panel.beginSheetModal(for:window){ [weak view] result in
            guard result == .OK, let url = panel.url, let view, view.isCurrent else{return}
            Task { @MainActor in
                let message = await view.mounted.select(url)
                if view.isCurrent { view.clipboard.feedback(view,message) }
            }
        }
    }
    @objc func forgetMountedFolder() {
        guard let view = web as? DeskWebView else{return}
        view.clipboard.cancel()
        view.localPreview.close()
        view.mounted.clear()
        view.clipboard.feedback(view,"已取消目录关联。Finder 挂载和 NAS 文件未改变。")
    }
}
