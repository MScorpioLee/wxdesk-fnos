import AppKit
import CryptoKit
import WebKit
import UniformTypeIdentifiers

// Hand the receiving application a file promise, never a URL with a credential.
// Resolve it only after the user drops it, with the current WebKit session.
class FileReceiver: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session:URLSession, task:URLSessionTask, willPerformHTTPRedirection response:HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler:@escaping(URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct DeskAttachment {
    let name:String
    let url:URL
    let fingerprint:String?
    let openedID:String?
    init?(_ link:String, server:Endpoint) {
        guard let url=URL(string:link),server.permits(url),
              var parts=URLComponents(url:url,resolvingAgainstBaseURL:false),
              parts.percentEncodedPath=="/app/wxdesk/api/files/download",parts.fragment==nil else{return nil}
        // Match URLSearchParams on the gateway, including form-encoded spaces.
        parts.percentEncodedQuery=parts.percentEncodedQuery?.replacingOccurrences(of:"+",with:"%20")
        guard let fields=parts.queryItems,fields.count==2,
              let box=fields.first(where:{$0.name=="box"})?.value,["inbox","outbox"].contains(box),
              let name=fields.first(where:{$0.name=="name"})?.value,MountedFolder.validName(name) else{return nil}
        self.name=name;self.url=url;fingerprint=nil;openedID=nil
    }

    // A remote clipboard URI is never an address to open. Keep only its
    // filename and a digest for comparison against the NAS's live selection.
    init?(clipboardURI:String,server:Endpoint,openedID:String?=nil){
        guard let parsed=MountedFolder.parse(clipboardURI) else{return nil}
        if let openedID {
            guard openedID.utf8.count==32,openedID.allSatisfy({"0123456789abcdef".contains($0)}) else{return nil}
        }
        self.openedID=openedID
        self.name=parsed.name
        let path=parsed.path
        self.url=server.base.appendingPathComponent(openedID == nil ? "api/clipboard/file" : "api/open/file")
        self.fingerprint=SHA256.hash(data:Data(path.utf8)).map{String(format:"%02x",$0)}.joined()
    }
}

@MainActor final class AttachmentPromise: NSObject, NSFilePromiseProviderDelegate {
    private weak var view:DeskWebView?
    private let file:DeskAttachment
    init(_ file:DeskAttachment, view:DeskWebView){ self.file=file;self.view=view }
    func filePromiseProvider(_ filePromiseProvider:NSFilePromiseProvider,fileNameForType fileType:String)->String{file.name}
    nonisolated func filePromiseProvider(_ filePromiseProvider:NSFilePromiseProvider, writePromiseTo url:URL,
                                          completionHandler:@escaping(Error?) -> Void) {
        Task { @MainActor in
            do {try await write(url);completionHandler(nil)}
            catch {completionHandler(error)}
        }
    }
    static func authenticated(_ url:URL,view:DeskWebView) async throws -> (URLRequest,URLSessionConfiguration) {
        guard let server=view.server,view.isCurrent,
              server.permits(url),let current=view.url,server.permits(current),
              current.path==server.base.path else {throw Notice("工作台已断开。")}
        let cookies=await view.configuration.websiteDataStore.httpCookieStore.allCookies()
        #if WXDESK_SMOKE
        let expected=cookies.first(where:{$0.name.hasPrefix("wxdesk_test_")})?.name ?? ""
        #else
        let expected=server.isLANHTTP ? "wxdesk_lan_paired" : "__Secure-wxdesk_paired"
        #endif
        guard let cookie=cookies.first(where:{$0.name==expected && $0.isHTTPOnly && $0.isSecure == !server.isLANHTTP &&
            $0.path=="/app/wxdesk/" && $0.domain.lowercased()==server.base.host?.lowercased()}),
              view.isCurrent,view.server?.origin==server.origin,view.url==current else {
            throw Notice("请重新连接工作台后获取文件。")
        }
        let cfg=URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies=false;cfg.httpCookieStorage=nil;cfg.urlCache=nil;cfg.urlCredentialStorage=nil
        if server.isLANHTTP {cfg.connectionProxyDictionary=[:]}
        var req=URLRequest(url:url,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:60)
        req.setValue(cookie.name+"="+cookie.value,forHTTPHeaderField:"Cookie")
        req.setValue(server.origin,forHTTPHeaderField:"Origin")
        req.setValue("identity",forHTTPHeaderField:"Accept-Encoding")
        return (req,cfg)
    }
    func request() async throws -> (URLRequest,URLSessionConfiguration) {
        guard let view else{throw Notice("工作台已断开。")}
        var (req,cfg)=try await Self.authenticated(file.url,view:view)
        if let fingerprint=file.fingerprint {
            req.httpMethod="POST"
            req.setValue("1",forHTTPHeaderField:"X-Wxdesk")
            req.setValue("application/json",forHTTPHeaderField:"Content-Type")
            let body=file.openedID.map{["id":$0]} ?? ["fingerprint":fingerprint]
            req.httpBody=try JSONSerialization.data(withJSONObject:body)
        }
        return (req,cfg)
    }
    func write(_ destination:URL) async throws {
        guard destination.isFileURL,let view else {throw Notice("工作台已断开。")}
        let (req,cfg)=try await request()
        let session=URLSession(configuration:cfg,delegate:FileReceiver(),delegateQueue:nil)
        defer {session.invalidateAndCancel()}
        let (temporary,response)=try await session.download(for:req)
        defer {try? FileManager.default.removeItem(at:temporary)}
        guard view.isCurrent,let http=response as? HTTPURLResponse,http.statusCode==200,http.url==file.url,
              http.mimeType=="application/octet-stream",http.expectedContentLength>=0,
              let size=try temporary.resourceValues(forKeys:[.fileSizeKey]).fileSize,Int64(size)==http.expectedContentLength
        else {throw Notice("未能从工作台下载完整文件。")}
        // moveItem refuses to overwrite, even when Finder races another download.
        try FileManager.default.moveItem(at:temporary,to:destination)
    }
}

@MainActor private final class DragArea:NSView, NSDraggingSource {
    var file:DeskAttachment? {didSet{if oldValue?.url != file?.url {anchor=nil}}}
    weak var desk:DeskWebView?
    private var anchor:NSPoint?
    override func resetCursorRects(){addCursorRect(bounds,cursor:.openHand)}
    override func mouseDown(with event:NSEvent){
        if event.modifierFlags.contains(.control){rightMouseDown(with:event);return}
        anchor=event.clickCount==1 ? event.locationInWindow : nil
    }
    override func mouseUp(with event:NSEvent){
        defer {anchor=nil}
        guard let anchor,let file,let desk,superview===desk,
              hypot(anchor.x-event.locationInWindow.x,anchor.y-event.locationInWindow.y)<3,
              bounds.contains(convert(event.locationInWindow,from:nil)) else{return}
        desk.copyFromHandle(file)
    }
    override func rightMouseDown(with event:NSEvent){
        anchor=nil
        guard let file,desk?.isCurrent==true else{return}
        let menu=NSMenu()
        let item=menu.addItem(withTitle:"复制文件到 Mac",action:#selector(copyFile(_:)),keyEquivalent:"")
        item.target=self;item.representedObject=file.url
        if LocalPreview.supports(file.name) {
            let preview=menu.addItem(withTitle:"在 Mac 预览",action:#selector(previewFile(_:)),keyEquivalent:"")
            preview.target=self;preview.representedObject=file.url
        }
        NSMenu.popUpContextMenu(menu,with:event,for:self)
    }
    @objc private func previewFile(_ item:NSMenuItem){
        guard let file,let desk,superview===desk,item.representedObject as? URL == file.url else{return}
        desk.clipboard.cancel()
        desk.previewOnMac(file:file)
    }
    @objc private func copyFile(_ item:NSMenuItem){
        guard let file,let desk,superview===desk,item.representedObject as? URL == file.url else{return}
        desk.copyFromHandle(file)
    }
    override func mouseDragged(with event:NSEvent){
        guard let anchor,hypot(anchor.x-event.locationInWindow.x,anchor.y-event.locationInWindow.y)>=3,
              let file,let desk,desk.isCurrent else{return}
        self.anchor=nil
        let delegate=AttachmentPromise(file,view:desk)
        let type=UTType(filenameExtension:(file.name as NSString).pathExtension)
        let provider=NSFilePromiseProvider(fileType:type?.conforms(to:.data)==true ? type!.identifier : UTType.data.identifier,
                                           delegate:delegate)
        provider.userInfo=delegate
        let item=NSDraggingItem(pasteboardWriter:provider)
        let image=NSWorkspace.shared.icon(for:type ?? .data)
        let point=convert(event.locationInWindow,from:nil)
        item.setDraggingFrame(NSRect(x:point.x-18,y:point.y-18,width:36,height:36),contents:image)
        beginDraggingSession(with:[item],event:event,source:self)
    }
    func draggingSession(_ session:NSDraggingSession,sourceOperationMaskFor context:NSDraggingContext)->NSDragOperation {
        context == .outsideApplication ? .copy : []
    }
}

@MainActor final class DeskWebView:WKWebView {
    var clipboard:ChatClipboard!
    weak var deskApp:DeskApp?
    var server:Endpoint?{deskApp?.endpoint}
    var isCurrent:Bool{deskApp?.web===self && deskApp?.quitting==false}
    var copyingFiles=false
    let localPreview=LocalPreview()
    let mounted=MountedAccess()
    lazy var drive=AttachmentDrive(view:self)
    private var areas=[DragArea]()
    #if WXDESK_SMOKE
    var visibleHandles:Int {areas.count}
    func testDrop(to destination:URL) async throws {
        guard let file=areas.first?.file else {throw Notice("test: missing handle")}
        try await AttachmentPromise(file,view:self).write(destination)
    }
    #endif
    // A native drag may start only from a small, visibly labelled handle.
    func updateAreas(_ rows:[[String:Any]],_ endpoint:Endpoint){
        var count=0
        for row in rows.prefix(48) {
            guard let link=row["href"] as? String,let file=DeskAttachment(link,server:endpoint),
                  let x=row["x"] as? Double,let y=row["y"] as? Double,
                  let w=row["w"] as? Double,let h=row["h"] as? Double,
                  (0...bounds.width).contains(x),(0...bounds.height).contains(y),
                  (16...110).contains(w),(16...55).contains(h) else{continue}
            let rect=NSRect(x:x,y:isFlipped ? y : bounds.height-y-h,width:w,height:h)
            if count==areas.count {let area=DragArea();area.desk=self;areas.append(area);addSubview(area)}
            let area=areas[count];area.file=file;area.frame=rect
            area.toolTip="单击将「"+file.name+"」复制到 Mac，或拖到 Finder 直接保存"
            count+=1
        }
        while areas.count>count{areas.removeLast().removeFromSuperview()}
    }
    // Route only the explicit handles ahead of WebKit's internal content views.
    override func hitTest(_ point:NSPoint)->NSView?{
        if !isHidden,let parent=superview {
            let local=convert(point,from:parent)
            if let area=areas.first(where:{$0.frame.contains(local)}) {return area}
        }
        return super.hitTest(point)
    }
}

@MainActor private final class DragBridge:NSObject,WKScriptMessageHandler {
    func userContentController(_ controller:WKUserContentController,didReceive message:WKScriptMessage) {
        guard let view=message.webView as? DeskWebView,view.isCurrent,
              message.frameInfo.isMainFrame,let server=view.server,let url=message.frameInfo.request.url,
              server.permits(url),url.path==server.base.path,let rows=message.body as? [[String:Any]] else{return}
        view.updateAreas(rows,server)
    }
}

extension DeskApp {
    func installFileDrag(_ config:WKWebViewConfiguration){
        config.userContentController.add(DragBridge(),name:"wxdeskDrag")
        let hint = """
          (()=>{
            const guide=document.getElementById('inbox-guide');
            if(!guide)return;
            for(const node of guide.childNodes)if(node.nodeType===Node.TEXT_NODE)
              node.textContent=node.textContent.replace('点「下载」才会保存到本机。','点「下载」另存到本机。');
            guide.append(' 单击「拖出」将文件复制到 Mac，可在 Finder 中粘贴。');
          })();
          """
        config.userContentController.addUserScript(WKUserScript(source:hint,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
    }
    func mountFileDrag(_ view:DeskWebView){view.deskApp=self}
}

extension DeskApp {
    @objc func captureChat(){click("capture-chat")}
    @objc func pasteMacImage(){
        // Only read the pasteboard on this explicit local menu/shortcut action.
        // Nothing on the web page can invoke the action or request a local image.
        guard let web,let endpoint,let url=web.url,endpoint.permits(url),url.path==endpoint.base.path else{return}
        guard let image=NSImage(pasteboard:NSPasteboard.general),let data=image.tiffRepresentation,
              let rep=NSBitmapImageRep(data:data),let png=rep.representation(using:.png,properties:[:]),
              png.count<=12*1024*1024 else {NSSound.beep();return}
        web.callAsyncJavaScript("return window.wxdeskDrop?.offerPng(png) ?? false",
            arguments:["png":png.base64EncodedString()],in:nil,in:.page){ result in
                if (try? result.get() as? Bool) != true {NSSound.beep()}
            }
    }
}
