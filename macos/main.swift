import AppKit
import WebKit

@MainActor final class DeskApp: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate {
    var window: NSWindow!
    lazy var login=ConnectView { [weak self] in self?.begin() }
    var endpoint:Endpoint?
    var web:WKWebView?
    var joining:Task<Void,Never>?
    var downloads:[ObjectIdentifier:WKDownload]=[:]
    var quitting=false
    #if WXDESK_SMOKE
    let probe=SmokeProbe()
    #endif

    func applicationDidFinishLaunching(_ note:Notification){
        menu()
        window=NSWindow(contentRect:NSRect(origin:.zero,size:ConnectView.size),
            styleMask:[.titled,.closable,.miniaturizable,.fullSizeContentView],backing:.buffered,defer:false)
        window.isReleasedWhenClosed=false;window.delegate=self
        window.title="微信工作台"
        window.isRestorable=false
        showEntry(nil)
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps:true)
        #if WXDESK_SMOKE
        Task {await probe.run(self)}
        #endif
    }
    func menu(){
        let bar=NSMenu()
        func section(_ title:String)->NSMenu{
            let item=NSMenuItem()
            bar.addItem(item)
            let menu=NSMenu(title:title)
            item.submenu=menu
            return menu
        }
        let app=section("微信工作台")
        app.addItem(withTitle:"关于微信工作台",action:#selector(NSApplication.orderFrontStandardAboutPanel(_:)),keyEquivalent:"")
        app.addItem(.separator())
        app.addItem(withTitle:"隐藏微信工作台",action:#selector(NSApplication.hide(_:)),keyEquivalent:"h")
        app.addItem(withTitle:"退出微信工作台",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        let edit=section("编辑")
        for (title,selector,key) in [("撤销","undo:","z"),("重做","redo:","Z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle:title,action:NSSelectorFromString(selector),keyEquivalent:key)
        }
        let work=section("工作台")
        for (title,selector,key) in [("收发文件",#selector(files),"O"),("重新连接画面",#selector(reload),"r"),("锁定并断开",#selector(disconnect),"l")] {
            let item=work.addItem(withTitle:title,action:selector,keyEquivalent:key);item.target=self
        }
        let win=section("窗口")
        win.addItem(withTitle:"最小化",action:#selector(NSWindow.performMiniaturize(_:)),keyEquivalent:"m")
        win.addItem(withTitle:"关闭窗口",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        NSApp.windowsMenu=win;NSApp.mainMenu=bar
    }
    func showEntry(_ error:String?){
        if window.styleMask.contains(.fullScreen) {
            window.toggleFullScreen(nil)
        }
        let last=window.frame
        window.contentView=nil
        window.contentMinSize=NSSize(width:1,height:1)
        window.styleMask.remove(.resizable)
        window.styleMask.insert(.fullSizeContentView)
        window.titlebarAppearsTransparent=true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground=true
        window.setContentSize(ConnectView.size)
        window.setFrameOrigin(NSPoint(x:last.midX-window.frame.width/2,y:last.midY-window.frame.height/2))
        login.frame=NSRect(origin:.zero,size:ConnectView.size)
        window.contentView=login
        login.reset(error)
        window.makeFirstResponder(login.address.stringValue.isEmpty ? login.address : login.code)
    }
    func begin(){
        guard joining==nil,web==nil else{return}
        let password=login.usesPassword
        let secret=password ? login.code.stringValue : login.code.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        login.code.stringValue=""
        do{
            let server=try Endpoint(login.address.stringValue)
            login.message(password ? "正在核对内网入口并登录微信 1…" : "正在验证工作台和一次性配对码…",pending:true)
            joining=Task {
                defer {joining=nil}
                do{
                    let cookie=try await Pairing.connect(server,secret,password:password)
                    if Task.isCancelled {await Pairing.lock(server,cookie:cookie);return}
                    await enter(server,cookie:cookie)
                }catch{
                    if !Task.isCancelled {login.message(humanError(error));window.makeFirstResponder(login.code)}
                }
            }
        }catch {login.message(humanError(error));window.makeFirstResponder(login.address)}
    }
    func enter(_ server:Endpoint,cookie:HTTPCookie) async {
        let config=WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically=false
        await config.websiteDataStore.httpCookieStore.setCookie(cookie)
        let view=WKWebView(frame:.zero,configuration:config)
        view.navigationDelegate=self;view.uiDelegate=self
        view.allowsBackForwardNavigationGestures=false
        endpoint=server;web=view
        window.contentView=nil
        window.titleVisibility = .visible
        window.titlebarAppearsTransparent=false;window.isMovableByWindowBackground=false
        window.styleMask.remove(.fullSizeContentView)
        window.styleMask.insert(.resizable)
        window.contentMinSize=NSSize(width:720,height:470)
        let visible=(window.screen ?? NSScreen.main)?.visibleFrame.size ?? NSSize(width:1280,height:800)
        window.setContentSize(NSSize(width:min(1180,visible.width-54),height:min(790,visible.height-90)))
        window.center()
        window.contentView=view
        window.makeFirstResponder(view)
        view.load(URLRequest(url:server.base,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:18))
    }
    func click(_ id:String) {
        web?.evaluateJavaScript("document.querySelector('#workspace:not([hidden]) #"+id+"')?.click();void 0")
    }
    @objc func files(){ click("files") }
    @objc func reload(){ click("reconnect") }
    @objc func disconnect(){leave(nil)}
    func leave(_ error:String?){
        guard let web,let server=endpoint else{return}
        endpoint=nil;self.web=nil
        web.navigationDelegate=nil;web.uiDelegate=nil;web.stopLoading()
        for d in Array(downloads.values) {d.cancel {_ in}}
        downloads.removeAll()
        Task {await self.endSession(web, server)}
        showEntry(error)
    }
    private func endSession(_ view:WKWebView,_ server:Endpoint) async {
        let store=view.configuration.websiteDataStore.httpCookieStore
        let cookies=await store.allCookies()
        for current in cookies where current.path==server.base.path || current.path=="/app/wxdesk/" {
            guard current.domain.lowercased()==server.base.host?.lowercased() else{continue}
            #if !WXDESK_SMOKE
            guard current.name == (server.isLANHTTP ? "wxdesk_lan_paired" : "__Secure-wxdesk_paired") else{continue}
            #endif
            await store.deleteCookie(current)
            await Pairing.lock(server,cookie:current)
        }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool{true}
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply{
        joining?.cancel()
        guard let endpoint,let web,!quitting else{return .terminateNow}
        quitting=true
        Task {await self.endSession(web,endpoint);sender.reply(toApplicationShouldTerminate:true)}
        return .terminateLater
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error:Error){
        if view===web && (error as NSError).code != NSURLErrorCancelled {leave(humanError(error))}
    }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error:Error){
        if view===web && (error as NSError).code != NSURLErrorCancelled {leave(humanError(error))}
    }
    func webViewWebContentProcessDidTerminate(_ view:WKWebView){if view===web {leave("画面进程退出，请重新连接。")}}
    func allowedDownload(_ url:URL?) -> Bool {
        guard let url, endpoint?.permits(url)==true else{return false}
        return url.path=="/app/wxdesk/api/files/download"
    }
    func webView(_ view:WKWebView,decidePolicyFor action:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void){
        guard let url=action.request.url,endpoint?.permits(url)==true,action.targetFrame != nil else{return decisionHandler(.cancel)}
        if action.shouldPerformDownload || allowedDownload(url){
            return decisionHandler(allowedDownload(url) && action.sourceFrame.isMainFrame ? .download : .cancel)
        }
        decisionHandler(.allow)
    }
    func webView(_ view:WKWebView,decidePolicyFor response:WKNavigationResponse,decisionHandler:@escaping(WKNavigationResponsePolicy)->Void){
        guard let url=response.response.url,endpoint?.permits(url)==true else{return decisionHandler(.cancel)}
        if allowedDownload(url) {return decisionHandler(.download)}
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)
    }
    func webView(_ view:WKWebView,runOpenPanelWith parameters:WKOpenPanelParameters,initiatedByFrame frame:WKFrameInfo,completionHandler:@escaping([URL]?)->Void){
        guard view===web,frame.isMainFrame,let endpoint,let current=view.url,
              endpoint.permits(current),current.path==endpoint.base.path else{return completionHandler(nil)}
        #if WXDESK_SMOKE
        completionHandler([probe.upload])
        #else
        let panel=NSOpenPanel()
        panel.canChooseFiles=true;panel.canChooseDirectories=false;panel.allowsMultipleSelection=false
        panel.prompt="上传到待发送"
        panel.beginSheetModal(for:window){result in completionHandler(result == .OK ? panel.urls : nil)}
        #endif
    }
    func webView(_ view:WKWebView,navigationAction:WKNavigationAction,didBecome download:WKDownload){track(download)}
    func webView(_ view:WKWebView,navigationResponse:WKNavigationResponse,didBecome download:WKDownload){track(download)}
    func track(_ download:WKDownload){downloads[ObjectIdentifier(download)]=download;download.delegate=self}
    func download(_ download:WKDownload,willPerformHTTPRedirection response:HTTPURLResponse,newRequest:URLRequest,decisionHandler:@escaping(WKDownload.RedirectPolicy)->Void){
        decisionHandler(.cancel)
    }
    func download(_ download:WKDownload,decideDestinationUsing response:URLResponse,suggestedFilename:String,completionHandler:@escaping(URL?)->Void){
        guard allowedDownload(response.url),let http=response as? HTTPURLResponse,http.statusCode==200,
              http.value(forHTTPHeaderField:"Content-Disposition")?.lowercased().hasPrefix("attachment")==true else {
            downloads.removeValue(forKey:ObjectIdentifier(download));completionHandler(nil);return
        }
        #if WXDESK_SMOKE
        completionHandler(probe.destination);return
        #else
        let panel=NSSavePanel()
        panel.nameFieldStringValue=(suggestedFilename as NSString).lastPathComponent
        panel.prompt="保存到 Mac"
        panel.beginSheetModal(for:window){[weak self] result in
            guard result == .OK,let path=panel.url,!FileManager.default.fileExists(atPath:path.path) else{
                self?.downloads.removeValue(forKey:ObjectIdentifier(download));completionHandler(nil)
                if result == .OK {self?.warning("请选择新的文件名，已有文件会保留。")}
                return
            }
            completionHandler(path)
        }
        #endif
    }
    func downloadDidFinish(_ download:WKDownload){downloads.removeValue(forKey:ObjectIdentifier(download))}
    func download(_ download:WKDownload,didFailWithError error:Error,resumeData:Data?){
        if downloads.removeValue(forKey:ObjectIdentifier(download)) != nil && (error as NSError).code != NSURLErrorCancelled {
            warning("保存未完成，请确认工作台已解锁并检查文件是否仍然存在。")
        }
    }
    func warning(_ message:String){
        #if WXDESK_SMOKE
        probe.fail("transfer")
        #else
        let alert=NSAlert();alert.messageText=message;alert.beginSheetModal(for:window)
        #endif
    }
}

MainActor.assumeIsolated {
    let app=NSApplication.shared
    let delegate=DeskApp()
    app.delegate=delegate
    app.setActivationPolicy(.regular)
    withExtendedLifetime(delegate) {app.run()}
}
