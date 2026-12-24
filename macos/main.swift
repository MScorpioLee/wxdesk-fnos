import AppKit
import WebKit
import Network

@MainActor final class DeskApp: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSMenuItemValidation {
    var window: NSWindow!
    lazy var login=ConnectView { [weak self] in self?.begin() }
    var endpoint:Endpoint?
    var web:WKWebView?
    var joining:Task<Void,Never>?
    var downloads:[ObjectIdentifier:WKDownload]=[:]
    var quitting=false
    private var device:DeviceGrant?
    private var renewal:Task<Void,Never>?
    private var renewalTimer:Timer?
    private var retryOrigin:String?
    private var needsPage=false
    private let network=NWPathMonitor()
    private var wasOffline=false
    private let serverKey="lastVerifiedOrigin"
    var rememberedOrigin:String? {
        guard let domain=Bundle.main.bundleIdentifier else{return nil}
        // Exclude NSArgumentDomain. Only -server can explicitly override the saved address.
        return UserDefaults.standard.persistentDomain(forName:domain)?[serverKey] as? String
    }
    private enum DisplayMode:String { case sharp, smooth }
    private var modeItems:[DisplayMode:NSMenuItem]=[:]
    private var fullScreenItem:NSMenuItem!
    private var pendingEntry:(()->Void)?
    private var changingFullScreen=false
    private var minimizeRequested=false
    #if WXDESK_SMOKE
    let probe=SmokeProbe()
    #endif

    func applicationDidFinishLaunching(_ note:Notification){
        DeskWebView.cleanupCopiedFiles()
        menu()
        login.edited={ [weak self] in self?.stopRetry() }
        NSWorkspace.shared.notificationCenter.addObserver(self,selector:#selector(woke(_:)),
            name:NSWorkspace.didWakeNotification,object:nil)
        network.pathUpdateHandler={ [weak self] path in
            Task { @MainActor in
                guard let self else{return}
                let recovered=self.wasOffline && path.status == .satisfied
                self.wasOffline=path.status != .satisfied
                if recovered {self.woke(nil)}
            }
        }
        network.start(queue:DispatchQueue(label:"wxdesk.reconnect"))
        window=ChatWindow(contentRect:NSRect(origin:.zero,size:ConnectView.size),
            styleMask:[.titled,.closable,.miniaturizable,.fullSizeContentView],backing:.buffered,defer:false)
        window.isReleasedWhenClosed=false;window.delegate=self
        window.title="微信工作台"
        window.isRestorable=false
        do {
            let initial=try Endpoint.initial(arguments:CommandLine.arguments,remembered:rememberedOrigin)
            login.address.stringValue=initial?.origin ?? ""
            showEntry(nil)
            if let initial, login.usesDevice, !manualOnly(initial) {begin(automatic:true)}
        } catch {
            showEntry(error.localizedDescription)
        }
        window.center()
        window.makeKeyAndOrderFront(nil)
        #if !WXDESK_SMOKE
        NSApp.activate(ignoringOtherApps:true)
        #endif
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
        let recover=work.addItem(withTitle:"找回微信窗口",action:#selector(restoreChat),keyEquivalent:"R")
        recover.target=self
        let copyRemote=work.addItem(withTitle:"取回微信剪贴板内容",action:#selector(pullClipboard),keyEquivalent:"C")
        copyRemote.target=self
        work.addItem(withTitle:"附件盘 · 自动连接",action:#selector(reconnectDrive),keyEquivalent:"").target=self
        work.addItem(withTitle:"选择已挂载的附件目录…",action:#selector(selectMountedFolder),keyEquivalent:"").target=self
        work.addItem(withTitle:"取消附件目录关联",action:#selector(forgetMountedFolder),keyEquivalent:"").target=self
        let shot=work.addItem(withTitle:"截取微信画面",action:#selector(captureChat),keyEquivalent:"a")
        shot.keyEquivalentModifierMask=[.control,.command]
        shot.target=self
        let pasteImage=work.addItem(withTitle:"粘贴 Mac 剪贴板图片到微信",action:#selector(pasteMacImage),keyEquivalent:"v")
        pasteImage.keyEquivalentModifierMask=[.control,.command]
        pasteImage.target=self
        let display=section("画面")
        display.autoenablesItems=false
        for (mode,title) in [(DisplayMode.sharp,"自动适配并高清"),(.smooth,"流畅")] {
            let item=display.addItem(withTitle:title,action:#selector(selectMode(_:)),keyEquivalent:"")
            item.target=self
            item.representedObject=mode.rawValue
            modeItems[mode]=item
        }
        reflectMode(nil)
        let win=section("窗口")
        fullScreenItem=win.addItem(withTitle:"进入全屏",action:#selector(toggleScreen),keyEquivalent:"f")
        fullScreenItem.keyEquivalentModifierMask=[.control,.command]
        fullScreenItem.target=self
        win.addItem(withTitle:"最小化",action:#selector(NSWindow.performMiniaturize(_:)),keyEquivalent:"m")
        win.addItem(withTitle:"关闭窗口",action:#selector(NSWindow.performClose(_:)),keyEquivalent:"w")
        NSApp.windowsMenu=win;NSApp.mainMenu=bar
    }
    func validateMenuItem(_ menuItem:NSMenuItem)->Bool {
        if menuItem.action == #selector(reconnectDrive) {
            let drive=(web as? DeskWebView)?.drive
            menuItem.title=drive?.menuTitle ?? "附件盘 · 未连接"
            return drive != nil
        }
        if menuItem.action == #selector(forgetMountedFolder) {
            return (web as? DeskWebView)?.mounted.configured == true
        }
        return web != nil && pendingEntry == nil
    }
    @objc private func reconnectDrive(){
        (web as? DeskWebView)?.drive.retry()
    }
    @objc private func toggleScreen(){
        if web != nil && pendingEntry == nil && !changingFullScreen {window.toggleFullScreen(nil)}
    }
    // The red button and Command-W both use performClose. Keep this window,
    // including its in-memory session and transfers, alive in the Dock.
    func windowShouldClose(_ sender:NSWindow)->Bool {
        guard sender === window,!quitting else{return true}
        guard !minimizeRequested else{return false}
        minimizeRequested=true
        minimizeWhenReady()
        return false
    }
    private func minimizeWhenReady(attempt:Int=0){
        guard minimizeRequested,!changingFullScreen,!quitting else{return}
        guard !window.isMiniaturized,window.attachedSheet==nil else{
            minimizeRequested=false
            return
        }
        if window.styleMask.contains(.fullScreen) {
            window.toggleFullScreen(nil)
            return
        }
        window.miniaturize(nil)
        // AppKit can ignore a close just after restoring a full-screen window.
        // Retry only if it hasn't started minimizing. A Dock reopen cancels this.
        guard minimizeRequested else{return}
        guard attempt<5 else{minimizeRequested=false;return}
        DispatchQueue.main.asyncAfter(deadline:.now()+0.15){ [weak self] in
            self?.minimizeWhenReady(attempt:attempt+1)
        }
    }
    func windowWillMiniaturize(_ notification:Notification){minimizeRequested=false}
    func windowWillEnterFullScreen(_ notification:Notification){changingFullScreen=true}
    func windowWillExitFullScreen(_ notification:Notification){changingFullScreen=true}
    func windowDidEnterFullScreen(_ notification:Notification){
        changingFullScreen=false
        fullScreenItem.title="退出全屏"
        minimizeWhenReady()
    }
    func windowDidExitFullScreen(_ notification:Notification){
        changingFullScreen=false
        fullScreenItem.title="进入全屏"
        let entry=pendingEntry
        pendingEntry=nil
        entry?()
        minimizeWhenReady()
    }
    func windowDidFailToEnterFullScreen(_ window:NSWindow){
        changingFullScreen=false
        minimizeWhenReady()
    }
    func windowDidFailToExitFullScreen(_ window:NSWindow){
        changingFullScreen=false
        if minimizeRequested {
            minimizeRequested=false
            NSApp.hide(nil)
        }
    }
    private func reflectMode(_ current:DisplayMode?){
        for (mode,item) in modeItems {
            item.state=(current ?? .sharp)==mode ? .on : .off
            item.isEnabled=current != nil
        }
    }
    @objc private func selectMode(_ sender:NSMenuItem){
        guard let view=web, sender.isEnabled, sender.state != .on,
              let name=sender.representedObject as? String,let mode=DisplayMode(rawValue:name) else{return}
        view.evaluateJavaScript("window.wxdeskDisplay?.setMode('\(mode.rawValue)');void 0")
    }
    func userContentController(_ userContentController:WKUserContentController,didReceive message:WKScriptMessage){
        guard let view=web,message.webView===view,
              message.frameInfo.isMainFrame,let url=message.frameInfo.request.url,
              let server=endpoint,server.permits(url),url.path==server.base.path,
              let value=message.body as? String else{return}
        if message.name=="wxdeskDisplayMode",let mode=DisplayMode(rawValue:value){reflectMode(mode)}
        if message.name=="wxdeskDevice",device != nil {
            if value=="lock" {disconnect()}
            else if value=="signedOut" {renew()}
        }
    }
    func showEntry(_ error:String?){
        reflectMode(nil)
        if window.styleMask.contains(.fullScreen) {
            window.contentView=nil
            pendingEntry={ [weak self] in self?.showEntry(error) }
            window.toggleFullScreen(nil)
            return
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
    private func manualOnly(_ server:Endpoint)->Bool{
        guard let domain=Bundle.main.bundleIdentifier else{return true}
        let key="manual."+DeviceStore.scope(server)
        return UserDefaults.standard.persistentDomain(forName:domain)?[key] as? Bool == true
    }
    private func requireManual(_ server:Endpoint,_ required:Bool){
        let key="manual."+DeviceStore.scope(server)
        if required {UserDefaults.standard.set(true,forKey:key)}
        else {UserDefaults.standard.removeObject(forKey:key)}
    }
    private func stopRetry(){
        renewalTimer?.invalidate()
        renewalTimer=nil
        retryOrigin=nil
    }
    private func schedule(_ delay:TimeInterval=900){
        renewalTimer?.invalidate()
        renewalTimer=Timer.scheduledTimer(timeInterval:delay,target:self,selector:#selector(woke(_:)),userInfo:nil,repeats:false)
    }
    @objc private func woke(_ sender:Any?){
        guard !quitting else{return}
        if device != nil {renew()}
        else if let retryOrigin, login.address.stringValue==retryOrigin,login.usesDevice {
            begin(automatic:true)
        }
    }
    // An expired or missing cookie needs a new session. A successful in-place
    // renewal must leave the running desktop and file transfers undisturbed.
    private func renew(){
        guard !quitting,renewal==nil,let grant=device,let server=endpoint,let view=web else{return}
        renewal=Task {
            defer {if !Task.isCancelled {renewal=nil}}
            let store=view.configuration.websiteDataStore.httpCookieStore
            let cookie=await store.allCookies().first {
                $0.name=="__Secure-wxdesk_paired" && $0.domain.lowercased()==server.base.host?.lowercased()
                && $0.path=="/app/wxdesk/" && $0.isSecure && $0.isHTTPOnly
            }
            do {
                let updated=try await Pairing.login(server,grant:grant,intent:.auto,cookie:cookie)
                guard !Task.isCancelled,web===view,!quitting else{
                    Task.detached {await Pairing.lock(server,cookie:updated.cookie)}
                    return
                }
                await store.setCookie(updated.cookie)
                guard !Task.isCancelled,web===view,!quitting else{
                    Task.detached {await Pairing.lock(server,cookie:updated.cookie)}
                    return
                }
                if updated.cookie.value != cookie?.value {(view as? DeskWebView)?.drive.stop()}
                if updated.renewed && !needsPage {
                    (view as? DeskWebView)?.drive.connect()
                    _ = try? await view.evaluateJavaScript("document.querySelector('#gate:not([hidden]) #retry:not([hidden])')?.click();void 0")
                    guard !Task.isCancelled,web===view,!quitting else{return}
                }else{
                    needsPage=false
                    view.load(URLRequest(url:server.base,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:18))
                }
                schedule()
            }catch{
                guard !Task.isCancelled,web===view,!quitting else{return}
                if error is Pairing.Denial {
                    requireManual(server,true)
                    leave(humanError(error))
                } else {schedule(30)}
            }
        }
    }
    func begin(automatic:Bool=false){
        guard joining==nil,web==nil,!quitting else{return}
        let password=login.usesPassword
        let usingDevice=login.usesDevice
        let secret=password ? login.code.stringValue : login.code.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        login.code.stringValue=""
        stopRetry()
        do{
            let server=try Endpoint(login.address.stringValue)
            if automatic && (!usingDevice || manualOnly(server)) {return}
            login.message(usingDevice ? "正在验证此 Mac 的设备授权…" :
                password ? "正在核对内网入口并登录微信 1…" : "正在验证工作台和一次性配对码…",pending:true)
            joining=Task {
                defer {joining=nil}
                do{
                    let result:Pairing.Session
                    if usingDevice {
                        guard let grant=try DeviceStore.local.load(server) else{throw Notice("请重新配对此 Mac。")}
                        result=try await Pairing.login(server,grant:grant,intent:automatic ? .auto : .manual)
                    } else {
                        result=try await Pairing.connect(server,secret,password:password)
                    }
                    if Task.isCancelled || quitting {
                        Task.detached {await Pairing.lock(server,cookie:result.cookie)}
                        return
                    }
                    // A one-time code for a different account never silently
                    // switches to an earlier grant on a subsequent restart.
                    if !server.isLANHTTP {requireManual(server,result.grant == nil)}
                    await enter(server,cookie:result.cookie,grant:result.grant)
                }catch{
                    guard !Task.isCancelled else{return}
                    if error is Pairing.Denial {requireManual(server,true)}
                    if usingDevice {login.reset(humanError(error))}
                    else {login.message(humanError(error))}
                    if automatic && error is URLError && login.usesDevice {
                        retryOrigin=server.origin
                        schedule(30)
                    }
                    window.makeFirstResponder(login.code)
                }
            }
        }catch {login.message(humanError(error));window.makeFirstResponder(login.address)}
    }
    func enter(_ server:Endpoint,cookie:HTTPCookie,grant:DeviceGrant?=nil) async {
        guard let file=Bundle.main.url(forResource:"display",withExtension:"js"),
              let display=try? String(contentsOf:file,encoding:.utf8) else{
            await Pairing.lock(server,cookie:cookie)
            showEntry("画面组件缺失，请重新安装微信工作台。")
            return
        }
        let config=WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically=false
        // Older gateways omit display.js. The same bundled controller is
        // idempotent on newer pages. Never inject into the streamed desktop.
        let script="""
        (() => {
          if (location.pathname !== '/app/wxdesk/') return;
          \(display)
          ;const report = () => {
            const value = window.wxdeskDisplay?.getMode();
            if (value === 'sharp' || value === 'smooth')
              window.webkit.messageHandlers.wxdeskDisplayMode.postMessage(value);
          };
          window.addEventListener('wxdesk-display-mode', report);
          if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', report, {once:true});
          else report();
        })();
        """
        config.userContentController.add(self,name:"wxdeskDisplayMode")
        config.userContentController.addUserScript(WKUserScript(source:script,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
        if grant != nil {
            let manage="""
            (() => {
              if (location.pathname !== '/app/wxdesk/') return;
              const send = action => window.webkit.messageHandlers.wxdeskDevice.postMessage(action);
              document.addEventListener('click', event => {
                if (!event.target.closest?.('#workspace:not([hidden]) #lock')) return;
                event.preventDefault();
                event.stopImmediatePropagation();
                send('lock');
              }, true);
              const gate = document.getElementById('gate');
              if (!gate) return;
              let signedOut = false;
              const check = () => {
                const next = !gate.hidden && !!gate.querySelector('form:not([hidden]) #code-field:not([hidden])');
                if (next && !signedOut) send('signedOut');
                signedOut = next;
              };
              new MutationObserver(check).observe(gate,{attributes:true,subtree:true,attributeFilter:['hidden']});
              check();
            })();
            """
            config.userContentController.add(self,name:"wxdeskDevice")
            config.userContentController.addUserScript(WKUserScript(source:manage,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
        }
        installFileDrag(config)
        await config.websiteDataStore.httpCookieStore.setCookie(cookie)
        UserDefaults.standard.set(server.origin,forKey:serverKey)
        login.address.stringValue=server.origin
        let clip=ChatClipboard()
        config.userContentController.add(clip,name:"wxdeskClipboard")
        config.userContentController.addUserScript(WKUserScript(source:ChatClipboard.script,injectionTime:.atDocumentEnd,forMainFrameOnly:true))
        let view=DeskWebView(frame:.zero,configuration:config)
        view.clipboard=clip
        view.mounted.configure(grant)
        view.autoresizingMask=[.width,.height]
        view.navigationDelegate=self;view.uiDelegate=self
        view.allowsBackForwardNavigationGestures=false
        endpoint=server;web=view
        device=grant
        if grant != nil {schedule()}
        window.contentView=nil
        window.titleVisibility = .visible
        window.titlebarAppearsTransparent=false;window.isMovableByWindowBackground=false
        window.styleMask.remove(.fullSizeContentView)
        window.styleMask.insert(.resizable)
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.contentMinSize=NSSize(width:720,height:470)
        let visible=(window.screen ?? NSScreen.main)?.visibleFrame.size ?? NSSize(width:1280,height:800)
        window.setContentSize(NSSize(width:min(1180,visible.width-54),height:min(790,visible.height-90)))
        window.center()
        window.contentView=view
        mountFileDrag(view)
        window.makeFirstResponder(view)
        view.load(URLRequest(url:server.base,cachePolicy:.reloadIgnoringLocalCacheData,timeoutInterval:18))
    }
    func click(_ id:String) {
        web?.evaluateJavaScript("document.querySelector('#workspace:not([hidden]) #"+id+"')?.click();void 0")
    }
    @objc private func restoreChat(){click("restore-window")}
    func applicationShouldHandleReopen(_ sender:NSApplication,hasVisibleWindows flag:Bool)->Bool {
        minimizeRequested=false
        if window.isMiniaturized {window.deminiaturize(nil)}
        window.makeKeyAndOrderFront(nil)
        return true
    }
    @objc func files(){ click("files") }
    @objc func reload(){ click("reconnect") }
    @objc func disconnect(){
        if let server=endpoint,device != nil {requireManual(server,true)}
        leave(nil)
    }
    func leave(_ error:String?){
        guard let web,let server=endpoint else{return}
        stopRetry()
        renewal?.cancel()
        renewal=nil
        device=nil
        needsPage=false
        (web as? DeskWebView)?.localPreview.close()
        (web as? DeskWebView)?.drive.stop()
        endpoint=nil;self.web=nil
        web.configuration.userContentController.removeScriptMessageHandler(forName:"wxdeskDevice")
        web.configuration.userContentController.removeScriptMessageHandler(forName:"wxdeskDisplayMode")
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
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication)->Bool{false}
    func applicationShouldTerminate(_ sender:NSApplication)->NSApplication.TerminateReply{
        stopRetry()
        renewal?.cancel()
        network.cancel()
        joining?.cancel()
        guard let endpoint,let web,!quitting else{return .terminateNow}
        (web as? DeskWebView)?.localPreview.close()
        quitting=true
        Task {
            await (web as? DeskWebView)?.drive.shutdown()
            await self.endSession(web,endpoint)
            sender.reply(toApplicationShouldTerminate:true)
        }
        return .terminateLater
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error:Error){
        navigationFailed(view,error)
    }
    func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error:Error){
        navigationFailed(view,error)
    }
    private func navigationFailed(_ view:WKWebView,_ error:Error){
        guard view===web,!quitting,(error as NSError).code != NSURLErrorCancelled else{return}
        if device != nil {
            needsPage=true
            schedule(15)
        } else {leave(humanError(error))}
    }
    func webViewWebContentProcessDidTerminate(_ view:WKWebView){
        navigationFailed(view,Notice("画面进程退出，请重新连接。"))
    }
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
