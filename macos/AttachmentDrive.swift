import AppKit
import Darwin
import WebKit

struct AttachmentEvent:Decodable,Sendable {
    let id:String
    let uri:String
    let size:Int64
    let at:Int64
    var ext:String { ((MountedFolder.parse(uri)?.name ?? "") as NSString).pathExtension.lowercased() }
    var safe:Bool {
        guard id.utf8.count == 32,id.allSatisfy({"0123456789abcdef".contains($0)}),
              (1...512*1024*1024).contains(size), at>0, let parsed=MountedFolder.parse(uri) else{return false}
        return Self.types.contains(ext) && parsed.name.utf8.count<=255
    }
    static let types:Set<String>=["pdf","doc","docx","xls","xlsx","ppt","pptx","txt","png","jpeg","jpg",
                                  "webp","gif","heic","mp4","m4v","mov","mp3","wav","m4a"]
    // Check the actual byte stream before handing any URL to Launch Services.
    // Never dispatch URLs supplied by a web page, scripts, archives or apps.
    func accepts(_ data:Data)->Bool {
        guard safe,!data.isEmpty else{return false}
        let header=Array(data.prefix(16))
        func ascii(_ value:String,_ offset:Int=0)->Bool {header.dropFirst(offset).starts(with:value.utf8)}
        switch ext {
        case "pdf":return ascii("%PDF-")
        case "docx","xlsx","pptx":return header.starts(with:[80,75,3,4])
        case "doc","xls","ppt":return header.starts(with:[208,207,17,224,161,177,26,225])
        case "png":return header.starts(with:[137,80,78,71,13,10,26,10])
        case "jpeg","jpg":return header.starts(with:[255,216,255])
        case "gif":return ascii("GIF87a") || ascii("GIF89a")
        case "webp":return ascii("RIFF") && ascii("WEBP",8)
        case "wav":return ascii("RIFF") && ascii("WAVE",8)
        case "mp3":return ascii("ID3") || (header.count>2 && header[0]==255 && header[1]&224==224)
        case "mp4","mov","m4v","m4a","heic":return ascii("ftyp",4)
        case "txt":
            return !ascii("#!") && !ascii("MZ") && !data.contains(0) &&
                !header.starts(with:[127,69,76,70]) && !header.starts(with:[207,250,237,254])
        default:return false
        }
    }
    func checked(_ url:URL,readOnlyVolume:Bool) -> Bool {
        guard safe,url.isFileURL,url.pathExtension.lowercased()==ext else{return false}
        let fd=Darwin.open(url.path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK|O_NOCTTY)
        guard fd>=0 else{return false}
        defer {Darwin.close(fd)}
        var info=stat()
        guard fstat(fd,&info)==0,info.st_mode&S_IFMT==S_IFREG,info.st_nlink==1,info.st_size==size else{return false}
        if readOnlyVolume {
            var fs=statfs()
            guard fstatfs(fd,&fs)==0,fs.f_flags & UInt32(MNT_RDONLY) != 0 else{return false}
        }
        var header=Data(count:Int(min(4096,size)))
        let n=header.withUnsafeMutableBytes{pread(fd,$0.baseAddress,$0.count,0)}
        return n==header.count && accepts(header)
    }
}

@MainActor final class AttachmentDrive {
    private weak var web:DeskWebView?
    private var disk:AutoMount?
    private var connection:Task<Void,Never>?
    private var gesture:Task<Void,Never>?
    private var armed:TimeInterval=0
    private var lastMount:TimeInterval = -100
    private var lastID:String?
    private var now:TimeInterval {ProcessInfo.processInfo.systemUptime}
    private var generation=0
    private lazy var channel:URLSession={
        let cfg=URLSessionConfiguration.ephemeral
        cfg.urlCache=nil;cfg.httpCookieStorage=nil;cfg.httpShouldSetCookies=false;cfg.urlCredentialStorage=nil
        cfg.timeoutIntervalForResource=7
        if web?.server?.isLANHTTP==true {cfg.connectionProxyDictionary=[:]}
        return URLSession(configuration:cfg,delegate:FileReceiver(),delegateQueue:nil)
    }()
    #if WXDESK_SMOKE
    private(set) var testOpened:URL?
    var testRoot:URL?
    #endif
    init(view:DeskWebView){web=view}
    var menuTitle:String {
        if connection != nil {return "附件盘 · 正在连接"}
        if disk?.isMounted==true {return "附件盘 · 已挂载，只读"}
        if web?.mounted.connected == true {return "附件盘 · 已关联网络目录"}
        return "附件盘 · 按需取回，点击重试挂载"
    }
    private var eligible:Bool {
        guard let web,web.isCurrent,let server=web.server,let url=web.url,server.permits(url),
              url.path==server.base.path,web.clipboard.inChat,web.window?.attachedSheet==nil else{return false}
        #if WXDESK_SMOKE
        return true
        #else
        return NSApp.isActive && web.window?.isKeyWindow==true && web.window?.isMiniaturized==false
        #endif
    }
    func cancelGesture(){
        armed=0;gesture?.cancel();gesture=nil
    }
    func mouseUp(){if eligible {armed=now+0.8}}
    func click(){
        guard armed>=now,eligible,let web else{return}
        cancelGesture()
        let nonce=UUID().uuidString.replacingOccurrences(of:"-",with:"").lowercased()
        gesture=Task { [weak self,weak web] in
            guard let self,let web else{return}
            await self.poll(web,nonce)
        }
    }
    func stop(){
        generation+=1
        cancelGesture()
        connection?.cancel();connection=nil
        disk?.unmount();disk=nil
        lastMount = -100
    }
    func shutdown() async {
        let drive=disk
        disk=nil
        stop()
        await drive?.unmountAndWait()
    }
    func retry(){
        guard connection==nil,disk?.isMounted != true else{return}
        connect(force:true)
    }
    func connect(force:Bool=false){
        guard let web,let server=web.server,web.isCurrent,connection==nil,
              disk?.isMounted != true,force || now-lastMount>35 else{return}
        lastMount=now
        let version=generation
        connection=Task { [weak self,weak web] in
            guard let self,let web else{return}
            defer {if self.generation==version {self.connection=nil}}
            web.mounted.restoreWhenConnected()
            guard !server.isLANHTTP else{return}
            let status=UserDefaults.standard
            status.set("ticket",forKey:"attachmentDriveStatus")
            do {
                let (data,cookie)=try await self.post(web,"mount",[:])
                let grant=try JSONDecoder().decode([String:String].self,from:data)
                guard let id=grant["id"],let password=grant["password"],id.utf8.count==32,password.utf8.count==64,
                      (id+password).allSatisfy({"0123456789abcdef".contains($0)}),web.isCurrent else{return}
                let target=server.base.appendingPathComponent("dav/"+id,isDirectory:true)
                status.set("preflight",forKey:"attachmentDriveStatus")
                // Check the exact endpoint with no credentials or redirected login.
                var check=URLRequest(url:target,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:5)
                check.httpMethod="OPTIONS"
                let (reply,response)=try await self.channel.bytes(for:check)
                reply.task.cancel()
                status.set((response as? HTTPURLResponse)?.statusCode,forKey:"lastDAVStatus")
                guard let http=response as? HTTPURLResponse,http.url==target,http.statusCode==401,
                      http.value(forHTTPHeaderField:"WWW-Authenticate")=="Basic realm=\"WXDesk-"+id+"\"",
                      await self.current(web,cookie:cookie),self.generation==version else{return}
                let disk=AutoMount(server:server)
                self.disk=disk
                status.set("mounting",forKey:"attachmentDriveStatus")
                let ok=await disk.mount(target,password:password)
                guard self.generation==version,await self.current(web,cookie:cookie) else{
                    disk.unmount();return
                }
                status.set(ok ? "mounted" : "fallback",forKey:"attachmentDriveStatus")
                if force {web.clipboard.feedback(web,ok ? "只读附件盘已连接。" : "暂时无法挂载，点击文件仍可按需取回。")}
            }catch{
                if !Task.isCancelled {status.set((error as NSError).code,forKey:"lastDriveError")}
                if force && !Task.isCancelled {web.clipboard.feedback(web,"挂载未完成，将通过工作台按需取回文件。")}
            }
        }
    }
    private func current(_ view:DeskWebView,cookie:String) async -> Bool {
        guard !Task.isCancelled,view.isCurrent,let server=view.server,
              let (request,_)=try? await AttachmentPromise.authenticated(server.base,view:view) else{return false}
        return request.value(forHTTPHeaderField:"Cookie")==cookie && !Task.isCancelled
    }
    private func post(_ view:DeskWebView,_ action:String,_ body:[String:String]) async throws -> (Data,String) {
        guard let url=view.server?.base.appendingPathComponent("api/open/"+action) else{throw CancellationError()}
        let (initial,_)=try await AttachmentPromise.authenticated(url,view:view)
        guard let cookie=initial.value(forHTTPHeaderField:"Cookie"),!Task.isCancelled else{throw CancellationError()}
        var request=initial
        request.httpMethod="POST"
        request.setValue("1",forHTTPHeaderField:"X-Wxdesk")
        request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        request.httpBody=try JSONSerialization.data(withJSONObject:body)
        let (bytes,response)=try await channel.bytes(for:request)
        defer {bytes.task.cancel()}
        guard let http=response as? HTTPURLResponse,http.url==url else{throw CancellationError()}
        if http.statusCode==204 {return (Data(),cookie)}
        guard http.statusCode==200,http.mimeType=="application/json",
              http.expectedContentLength<=16384 else{throw CancellationError()}
        var data=Data()
        for try await byte in bytes {
            guard data.count<16384 else{throw CancellationError()}
            data.append(byte)
        }
        return (data,cookie)
    }
    private func poll(_ view:DeskWebView,_ nonce:String) async {
        guard let server=view.server else{return}
        let deadline=now+4.8
        var first:String?
        while eligible && now<deadline && !Task.isCancelled {
            guard let (data,cookie)=try? await post(view,"poll",["nonce":nonce]),
                  first==nil || first==cookie,eligible,now<=deadline,!Task.isCancelled else{return}
            first=cookie
            if data.isEmpty {
                try? await Task.sleep(nanoseconds:240_000_000)
                continue
            }
            guard let event=try? JSONDecoder().decode(AttachmentEvent.self,from:data),event.id != lastID,
                  let file=DeskAttachment(clipboardURI:event.uri,server:server,openedID:event.id),
                  await current(view,cookie:cookie),eligible else{return}
            lastID=event.id
            guard event.safe else{
                view.clipboard.feedback(view,"此类型不会自动打开，请右键选择「下载到本机」。")
                return
            }
            do { try await open(view,event,file,cookie) }
            catch {
                if !Task.isCancelled && eligible {
                    view.clipboard.feedback(view,"无法打开此附件。请确认微信已下载原文件，或右键另存。")
                }
            }
            return
        }
    }
    private func open(_ view:DeskWebView,_ event:AttachmentEvent,_ file:DeskAttachment,_ cookie:String) async throws {
        var target:URL?
        if view.mounted.configured {
            target=await view.mounted.verifiedURL(event.uri,file:file,view:view)
        }
        if target==nil,let root=disk?.root {
            target=root.appendingPathComponent(event.id+"."+event.ext,isDirectory:false)
        }
        #if WXDESK_SMOKE
        if let root=testRoot {target=root.appendingPathComponent(event.id+"."+event.ext,isDirectory:false)}
        #endif
        if let url=target {
            // A disconnected network filesystem may block open(2). Stop
            // waiting and use authenticated transfer without blocking AppKit.
            let result=AsyncStream<Bool> { continuation in
              DispatchQueue.global(qos:.userInitiated).async {
                #if WXDESK_SMOKE
                continuation.yield(event.checked(url,readOnlyVolume:false))
                #else
                continuation.yield(event.checked(url,readOnlyVolume:true))
                #endif
                continuation.finish()
              }
              DispatchQueue.global().asyncAfter(deadline:.now()+3){continuation.finish()}
            }
            if await result.first(where:{_ in true})==true,await current(view,cookie:cookie),eligible,await launch(url) {return}
        }
        guard eligible,await current(view,cookie:cookie) else{return}
        if event.size>1024*1024 {view.clipboard.feedback(view,"正在取回附件，请保持工作台在前台…")}
        let (folder,budget)=try CopyCache.start()
        var keep=false
        defer {if !keep {CopyCache.remove(folder)}}
        let url=folder.appendingPathComponent(file.name,isDirectory:false)
        guard event.size<=budget,url.deletingLastPathComponent().path==folder.path,
              url.lastPathComponent==file.name else{throw CopyCache.unavailable}
        try await view.saveToMac(file,to:url,maxBytes:min(event.size,budget))
        guard event.checked(url,readOnlyVolume:false),
              chmod(url.path,0o400)==0,await current(view,cookie:cookie),eligible else{throw CancellationError()}
        keep=true
        CopyCache.expire(folder,after:CopyCache.lifetime)
        if !(await launch(url)){throw Notice("未找到本机应用。")}
    }
    private func launch(_ file:URL) async -> Bool {
        guard eligible,!Task.isCancelled,file.isFileURL else{return false}
        #if WXDESK_SMOKE
        testOpened=file
        return true
        #else
        let config=NSWorkspace.OpenConfiguration()
        config.activates=true
        config.addsToRecentItems=false
        config.promptsUserIfNeeded=false
        do {
            _ = try await NSWorkspace.shared.open(file,configuration:config)
            return true
        }catch{return false}
        #endif
    }
}
