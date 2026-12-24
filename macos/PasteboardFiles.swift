import AppKit
import WebKit
import Darwin

// One foreground data task per file. Inspect the headers *before* accepting
// the body, then let URLSession stream it to disk. All delegate callbacks run
// on that session's serial delegate queue.
private final class CopyReceiver:FileReceiver,URLSessionDataDelegate,@unchecked Sendable {
    let source:URL, destination:URL, limit:Int64
    private var completion:CheckedContinuation<Int64,Error>?
    private var written:Int64=0
    private var expected:Int64?
    private var output:FileHandle?
    private var failure=Notice("文件未完整下载，请检查连接后重试。")
    init(_ source:URL,_ destination:URL,_ limit:Int64,_ completion:CheckedContinuation<Int64,Error>){
        self.source=source;self.destination=destination;self.limit=limit;self.completion=completion
    }
    func urlSession(_ session:URLSession,dataTask:URLSessionDataTask,didReceive response:URLResponse,
                    completionHandler:@escaping(URLSession.ResponseDisposition)->Void){
        if let http=response as? HTTPURLResponse,http.statusCode != 200,
           source.path.hasSuffix("/api/clipboard/file") {
            failure=Notice("未取到当前附件。请先下载并重新复制，或另存到 /exchange/收件，再从「收发文件」取回。")
        }
        guard let http=response as? HTTPURLResponse,http.statusCode==200,http.url==source,
              http.mimeType=="application/octet-stream",http.expectedContentLength>=0,
              (http.value(forHTTPHeaderField:"Content-Encoding") ?? "identity").lowercased()=="identity"
        else {completionHandler(.cancel);return}
        guard http.expectedContentLength<=limit else {
            failure=Notice("文件超过 512 MiB 或暂存空间不足，请直接拖到 Finder 保存。")
            completionHandler(.cancel);return
        }
        let fd=Darwin.open(destination.path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0o600)
        guard fd>=0 else{completionHandler(.cancel);return}
        output=FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        expected=http.expectedContentLength
        completionHandler(.allow)
    }
    func urlSession(_ session:URLSession,dataTask:URLSessionDataTask,didReceive data:Data){
        guard let expected,let output,Int64(data.count)<=expected-written else{dataTask.cancel();return}
        do {
            try output.write(contentsOf:data)
            written+=Int64(data.count)
        }catch{
            failure=Notice("无法暂存文件，请检查 Mac 可用空间。")
            dataTask.cancel()
        }
    }
    func urlSession(_ session:URLSession,task:URLSessionTask,didCompleteWithError error:Error?){
        defer {completion=nil;output=nil;session.finishTasksAndInvalidate()}
        do{
            try output?.close()
            guard error==nil,expected==written,output != nil else{throw failure}
            completion?.resume(returning:written)
        }catch{completion?.resume(throwing:failure)}
    }
}

// A short focus change can occur entirely between two progress checks.
@MainActor private final class CopyFocus:NSObject {
    private(set) var lost=false
    init(_ view:DeskWebView) {
        super.init()
        #if !WXDESK_SMOKE
        NotificationCenter.default.addObserver(self,selector:#selector(cancel),
            name:NSWindow.didResignKeyNotification,object:view.window)
        NotificationCenter.default.addObserver(self,selector:#selector(cancel),
            name:NSApplication.didResignActiveNotification,object:NSApp)
        #endif
    }
    @objc private func cancel(){lost=true}
}

// The bounded variant writes only to an unpublished staging directory. The
// caller checks the session again before delivering the finished item.
private extension AttachmentPromise {
    func write(_ destination:URL,limit:Int64,matching:String?,check:@escaping () throws -> Void)
        async throws -> (size:Int64,cookie:String) {
        try check()
        let (request,config)=try await request()
        try check()
        guard let url=request.url,let cookie=request.value(forHTTPHeaderField:"Cookie"),matching==nil || matching==cookie
        else{throw Notice("会话已变更，请重新选择文件。")}
        config.timeoutIntervalForResource=300
        var watcher:Task<Void,Never>?
        defer {watcher?.cancel()}
        let size:Int64=try await withCheckedThrowingContinuation { continuation in
            let receiver=CopyReceiver(url,destination,limit,continuation)
            let session=URLSession(configuration:config,delegate:receiver,delegateQueue:nil)
            session.dataTask(with:request).resume()
            watcher=Task {
                while !Task.isCancelled {
                    do {try await Task.sleep(nanoseconds:250_000_000)} catch {return}
                    do {try check()} catch {session.invalidateAndCancel();return}
                }
            }
        }
        try check()
        return (size,cookie)
    }
    func confirm(_ cookie:String?) async throws {
        let (last,_)=try await request()
        guard last.value(forHTTPHeaderField:"Cookie")==cookie else{throw Notice("会话已变更，请重新选择文件。")}
    }
}

// Finder reads the local files later, possibly more than once. Keep a short
// lease even when switching apps, and collect expired leases after relaunch.
@MainActor private enum CopyCache {
    static let fm=FileManager.default
    static let limit:Int64=512*1024*1024
    static let lifetime:TimeInterval=30*60
    #if WXDESK_SMOKE
    static let root=fm.temporaryDirectory.appendingPathComponent("wxdesk-test-"+UUID().uuidString,isDirectory:true)
    #else
    static let root=fm.temporaryDirectory.appendingPathComponent("wxdesk-copies-v1",isDirectory:true)
    #endif
    static let unavailable=Notice("Mac 暂存空间不足或目录不可用，请直接拖到 Finder 保存。")
    static func directory(_ url:URL)->Date?{
        guard let attrs=try? fm.attributesOfItem(atPath:url.path),
              attrs[.type] as? FileAttributeType == .typeDirectory,
              attrs[.ownerAccountID] as? UInt32 == getuid(),
              attrs[.posixPermissions] as? Int == 0o700 else{return nil}
        return attrs[.modificationDate] as? Date
    }
    static func remove(_ folder:URL){
        guard directory(root) != nil,directory(folder) != nil,
              folder.deletingLastPathComponent().path==root.path,
              UUID(uuidString:folder.lastPathComponent) != nil else{return}
        try? fm.removeItem(at:folder)
    }
    static func expire(_ folder:URL,after delay:TimeInterval){
        DispatchQueue.main.asyncAfter(deadline:.now()+delay){remove(folder)}
    }
    static func batches() throws -> [URL] {
        guard directory(root) != nil else{throw unavailable}
        return try fm.contentsOfDirectory(at:root,includingPropertiesForKeys:nil)
            .filter {UUID(uuidString:$0.lastPathComponent) != nil && directory($0) != nil}
    }
    static func start(forFinder:Bool=true) throws -> (URL,Int64) {
        if !fm.fileExists(atPath:root.path) {
            try fm.createDirectory(at:root,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        }
        guard directory(root) != nil else{throw unavailable}
        var space=limit*2
        for batch in (forFinder ? try batches() : []) {
            for item in try fm.contentsOfDirectory(at:batch,includingPropertiesForKeys:nil) {
                let attrs=try fm.attributesOfItem(atPath:item.path)
                guard attrs[.type] as? FileAttributeType == .typeRegular,
                      let size=attrs[.size] as? Int64,size<=space else{throw unavailable}
                space-=size
            }
        }
        let free=try fm.attributesOfFileSystem(forPath:root.path)[.systemFreeSize] as? Int64 ?? 0
        let budget=min(limit,space,free-32*1024*1024)
        guard budget>0 else{throw unavailable}
        let folder=root.appendingPathComponent(UUID().uuidString,isDirectory:true)
        try fm.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
        guard directory(folder) != nil else{throw unavailable}
        return (folder,budget)
    }
}

extension DeskWebView {
    static func cleanupCopiedFiles(){
        for folder in (try? CopyCache.batches()) ?? [] {
            guard let modified=CopyCache.directory(folder) else{continue}
            let delay=CopyCache.lifetime+modified.timeIntervalSinceNow
            if delay<=0 {CopyCache.remove(folder)}
            else {CopyCache.expire(folder,after:min(delay,CopyCache.lifetime))}
        }
    }
    private var canCopyFiles:Bool {
        guard isCurrent,let server,let url,server.permits(url),url.path==server.base.path else{return false}
        #if WXDESK_SMOKE
        return true
        #else
        return NSApp.isActive && window?.isKeyWindow==true && window?.attachedSheet==nil
        #endif
    }

    // The URL is selected by the user in NSSavePanel. Do not write to it
    // until the private download has completed and its session is still live.
    func saveToMac(_ file:DeskAttachment,to destination:URL,maxBytes:Int64=512*1024*1024) async throws {
        let cancelled=Notice("下载已取消，请保持工作台在前台并重试。")
        guard destination.isFileURL,canCopyFiles,let origin=server?.origin else{throw cancelled}
        guard !copyingFiles else{throw Notice("正在获取其他文件，请稍候。")}
        guard !FileManager.default.fileExists(atPath:destination.path) else{throw Notice("文件已存在，请更换文件名。")}
        copyingFiles=true
        defer {copyingFiles=false}
        let (folder,budget)=try CopyCache.start(forFinder:false)
        defer {CopyCache.remove(folder)}
        let focus=CopyFocus(self)
        func check() throws {
            guard !Task.isCancelled,!focus.lost,canCopyFiles,server?.origin==origin,
                  CopyCache.directory(CopyCache.root) != nil,CopyCache.directory(folder) != nil else{throw cancelled}
        }
        let promise=AttachmentPromise(file,view:self)
        let temp=folder.appendingPathComponent("download",isDirectory:false)
        let result=try await promise.write(temp,limit:min(budget,maxBytes),matching:nil,check:check)
        try await promise.confirm(result.cookie)
        try check()
        try FileManager.default.moveItem(at:temp,to:destination)
    }

    func previewOnMac(file:DeskAttachment?=nil,image:Data?=nil) {
        let ticket=clipboard.generation
        let name=file?.name ?? "微信图片.png"
        guard LocalPreview.supports(name) else{
            return clipboard.feedback(self,"该类型不支持预览，请选择「下载到本机」。")
        }
        clipboard.feedback(self,"正在取回预览，请保持工作台在前台…")
        Task {
            do {
                guard canCopyFiles,let window,clipboard.generation==ticket else{return}
                let (folder,budget)=try CopyCache.start()
                var shown=false
                defer {if !shown {CopyCache.remove(folder)}}
                let path=folder.appendingPathComponent(name,isDirectory:false)
                guard path.deletingLastPathComponent().path==folder.path,path.lastPathComponent==name else{return}
                if let file {
                    try await saveToMac(file,to:path,maxBytes:budget)
                }else if let image,Int64(image.count)<=budget{
                    try image.write(to:path,options:.withoutOverwriting)
                }else{throw CopyCache.unavailable}
                guard canCopyFiles,clipboard.generation==ticket else{return}
                try localPreview.show(path,from:window){CopyCache.remove(folder)}
                shown=true
            }catch{
                guard canCopyFiles,clipboard.generation==ticket else{return}
                clipboard.feedback(self,(error as? Notice)?.errorDescription ?? "预览失败，请重新复制或下载后查看。")
            }
        }
    }

    // Only native gestures can call this entry point. No pasteboard data is
    // read, and partial batches never replace an existing clipboard.
    func copyToMac(_ files:[DeskAttachment]) async -> Bool {
        do {try await stageFiles(files);return true}
        catch {return false}
    }
    private func stageFiles(_ files:[DeskAttachment]) async throws {
        let cancelled=Notice("复制已取消。请保持工作台在前台，等复制完成后再切换窗口。")
        guard canCopyFiles,let board=clipboard?.board,let origin=server?.origin else{throw cancelled}
        guard !copyingFiles else{throw Notice("正在复制其他文件，请稍候。")}
        guard (1...32).contains(files.count),Set(files.map{$0.name.lowercased()}).count==files.count
        else{throw Notice("每次可复制 1 至 32 个文件，请分开复制同名文件。")}
        let revision=board.changeCount,generation=clipboard.generation,focus=CopyFocus(self)
        copyingFiles=true
        defer {copyingFiles=false}
        let (folder,budget)=try CopyCache.start()
        var published=false
        defer {if !published {CopyCache.remove(folder)}}
        var remaining=budget,urls=[NSURL]()
        var sessionCookie:String?
        func check() throws {
            guard !Task.isCancelled,!focus.lost,canCopyFiles,server?.origin==origin,
                  clipboard.generation==generation,board.changeCount==revision,
                  CopyCache.directory(CopyCache.root) != nil,CopyCache.directory(folder) != nil else{throw cancelled}
        }
        for file in files {
            let target=folder.appendingPathComponent(file.name,isDirectory:false)
            guard target.lastPathComponent==file.name,target.deletingLastPathComponent().path==folder.path
            else{throw cancelled}
            let promise=AttachmentPromise(file,view:self)
            let result=try await promise.write(target,limit:remaining,matching:sessionCookie,check:check)
            sessionCookie=result.cookie
            remaining-=result.size
            urls.append(target as NSURL)
        }
        try await AttachmentPromise(files[0],view:self).confirm(sessionCookie)
        try check()
        board.prepareForNewContents(with:.currentHostOnly)
        guard board.writeObjects(urls) else{throw Notice("无法写入 Mac 剪贴板。")}
        published=true
        CopyCache.expire(folder,after:CopyCache.lifetime)
    }

    func copyFromHandle(_ file:DeskAttachment){
        guard canCopyFiles,let board=clipboard?.board,!copyingFiles else{return}
        clipboard.cancel()
        let revision=board.changeCount,generation=clipboard.generation
        Task {
            guard canCopyFiles,board.changeCount==revision,clipboard.generation==generation,!copyingFiles else{return}
            showCopyNote("正在复制文件，请保持工作台在前台…",loading:true)
            do {
                try await stageFiles([file])
                showCopyNote("文件已复制，请在 30 分钟内到 Finder 按 ⌘V 粘贴。")
            } catch {
                showCopyNote((error as? Notice)?.errorDescription ?? "复制失败，请重试或拖到 Finder 保存。")
            }
        }
    }
    private func showCopyNote(_ text:String,loading:Bool=false){
        guard isCurrent else{return}
        callAsyncJavaScript("""
            const guide=document.getElementById('inbox-guide');
            if(!guide || !document.getElementById('help')?.open)return;
            let line=document.getElementById('wxdesk-copy-note');
            if(line)line.remove();
            line=document.createElement('p');line.id='wxdesk-copy-note';line.setAttribute('role','status');
            guide.after(line);
            line.textContent=text;
            if(!loading)setTimeout(()=>line.remove(),8000);
            """,arguments:["text":text,"loading":loading],in:nil,in:.page,completionHandler:nil)
    }
}
