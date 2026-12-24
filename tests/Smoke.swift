#if WXDESK_SMOKE
import AppKit
import WebKit

@MainActor final class SmokeProbe: NSObject {
    let root = URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
    var upload:URL { root.appendingPathComponent("测试上传.txt") }
    var destination:URL { root.appendingPathComponent("download.txt") }
    func fail(_ tag:String)->Never{
        print("FAILED",tag)
        exit(1)
    }
    func capture(_ view:NSView,_ file:String){
        view.layoutSubtreeIfNeeded()
        guard let rep=view.bitmapImageRepForCachingDisplay(in:view.bounds) else{return}
        view.cacheDisplay(in:view.bounds,to:rep)
        try? rep.representation(using:.png,properties:[:])?.write(to:root.appendingPathComponent(file))
    }
    func wait(_ tag:String,_ check:() async -> Bool) async {
        for _ in 0..<72 {
            if await check(){print("OK",tag);return}
            try? await Task.sleep(nanoseconds:90_000_000)
        }
        fail(tag)
    }
    private var miniaturized=false
    private var restored=false
    @objc private func windowChanged(_ note:Notification){
        switch note.name {
        case NSWindow.willCloseNotification: fail("the main window was closed instead of minimized")
        case NSWindow.didMiniaturizeNotification: miniaturized=true
        case NSWindow.didDeminiaturizeNotification: restored=true
        default: break
        }
    }
    private func minimizeAndReopen(_ app:DeskApp,commandW:Bool=false,waitForMediaPause:Bool=false) async {
        guard let window=app.window,let content=window.contentView else {fail("missing window")}
        let web=app.web
        let tag=(web == nil ? "entry" : "desktop") + (commandW ? " Command-W action" : " close button")
        let center=NotificationCenter.default
        miniaturized=false
        restored=false
        for name in [NSWindow.willCloseNotification,NSWindow.didMiniaturizeNotification,NSWindow.didDeminiaturizeNotification] {
            center.addObserver(self,selector:#selector(windowChanged(_:)),name:name,object:window)
        }
        defer {center.removeObserver(self,name:nil,object:window)}
        guard window.isVisible,!window.isMiniaturized else {fail(tag+" initial state")}
        if commandW {
            // Dispatch the actual menu action only to this fixture. The test app
            // deliberately stays in the background and never posts system keys.
            guard let item=NSApp.windowsMenu?.items.first(where:{$0.keyEquivalent=="w"}),
                  item.keyEquivalentModifierMask == .command,
                  let action=item.action,action == #selector(NSWindow.performClose(_:)),
                  NSApp.sendAction(action,to:window,from:item) else {fail("Command-W binding")}
        } else {
            guard let button=window.standardWindowButton(.closeButton),button.isEnabled,!button.isHidden
            else {fail(tag+" unavailable")}
            button.performClick(nil)
        }
        func sameWindow()->Bool {
            !app.quitting && app.window===window && window.contentView===content && app.web===web
        }
        await wait(tag+" minimizes without closing"){
            self.miniaturized && window.isMiniaturized && !window.styleMask.contains(.fullScreen) && sameWindow()
        }
        if waitForMediaPause {
            // Cross the gateway's 30-second background timeout before reopening.
            try? await Task.sleep(nanoseconds:36_000_000_000)
            guard window.isMiniaturized && sameWindow() else{fail("background state")}
        }
        _=app.applicationShouldHandleReopen(NSApp,hasVisibleWindows:false)
        await wait(tag+" Dock reopen restores the same window"){
            self.restored && !window.isMiniaturized && window.isVisible && sameWindow()
        }
    }
    func testFileTransfers(_ desktop:DeskWebView,root:URL) async {
        guard let server=desktop.server,let clip=desktop.clipboard,clip.board.name != .general,
              let link=try? await desktop.evaluateJavaScript("document.querySelector('#file-list a[download]').href") as? String,
              let attachment=DeskAttachment(link,server:server),attachment.fingerprint==nil,
              attachment.name=="测试附件.txt" else{fail("file fixture or isolated board")}
        let board=clip.board,fm=FileManager.default
        func urls()->[URL]{
            let items=board.readObjects(forClasses:[NSURL.self],options:[.urlReadingFileURLsOnly:true]) as? [NSURL]
            return (items ?? []).map{$0 as URL}
        }
        let exchange=Data("wxdesk-test".utf8),chat=Data("wxdesk-chat-file".utf8)
        let didCopy=await desktop.copyToMac([attachment])
        guard didCopy,urls().count==1,let copy=urls().first,
              copy.isFileURL,copy.lastPathComponent==attachment.name,copy.query==nil,
              (try? Data(contentsOf:copy))==exchange else{fail("GET exchange file URL and bytes")}
        let folder=copy.deletingLastPathComponent(),cache=folder.deletingLastPathComponent()
        guard UUID(uuidString:folder.lastPathComponent) != nil,cache.lastPathComponent.hasPrefix("wxdesk-test-"),
              UUID(uuidString:String(cache.lastPathComponent.dropFirst("wxdesk-test-".count))) != nil,
              cache.deletingLastPathComponent().resolvingSymlinksInPath().path==fm.temporaryDirectory.resolvingSymlinksInPath().path,
              let mode=try? fm.attributesOfItem(atPath:folder.path)[.posixPermissions] as? Int,mode==0o700,
              let fileMode=try? fm.attributesOfItem(atPath:copy.path)[.posixPermissions] as? Int,fileMode==0o600
        else{fail("private copy staging")}
        defer {board.clearContents();try? fm.removeItem(at:cache)}
        print("OK authenticated GET to a 0600 local file on an isolated pasteboard")

        let prefix="file:///config/xwechat_files/wxid_fixture/msg/"
        let path=prefix+"file/2026-12/%E8%81%8A%E5%A4%A9%E9%99%84%E4%BB%B6%2001.txt"
        let digest="c32b6313bab783f316af9b5c1b8de55d68413362d7211f2117490f19b6cf19e6"
        func parse(_ uri:String)->DeskAttachment? { DeskAttachment(clipboardURI:uri,server:server) }
        guard let privateFile=parse(path),privateFile.name=="聊天附件 01.txt",privateFile.fingerprint==digest,
              privateFile.url.absoluteString==server.origin+"/app/wxdesk/api/clipboard/file",
              let forged=parse(prefix+"file/2026-12/other.txt"),parse(prefix+"video/2026-12/sample.mp4") != nil,
              let decomposed=parse(prefix+"file/e%CC%81.txt"),let composed=parse(prefix+"file/%C3%A9.txt"),
              composed.fingerprint != decomposed.fingerprint else{fail("chat URI digest")}
        for value in ["file:///tmp/x","file://host/config/xwechat_files/user/msg/file/x",path+"?a=b",path+"#x",
                      "file:///config/xwechat_files/%2E%2E/msg/file/x",prefix+"file/2026-13/x",
                      prefix+"file/2026-12/sub/x",prefix+"file/%2E%2E",prefix+"file/%252e%252e",
                      prefix+"file/%2Fetc",prefix+"file/%5cx",prefix+"file/%00",prefix+"file/%ff"] {
            if parse(value) != nil {fail("unsafe chat file URI")}
        }
        do {
            let (request,config)=try await AttachmentPromise(privateFile,view:desktop).request()
            guard request.httpMethod=="POST",request.url==privateFile.url,config.httpCookieStorage==nil,
                  request.value(forHTTPHeaderField:"X-Wxdesk")=="1",request.value(forHTTPHeaderField:"Origin")==server.origin,
                  request.value(forHTTPHeaderField:"Content-Type")=="application/json",
                  let payload=request.httpBody,try JSONSerialization.jsonObject(with:payload) as? [String:String]==["fingerprint":digest]
            else{fail("fingerprint-only POST request")}
            guard await desktop.copyToMac([privateFile]),urls().count==1,let local=urls().first,
                  local.lastPathComponent==privateFile.name,try Data(contentsOf:local)==chat else{fail("POST chat clipboard bytes")}
            let revision=board.changeCount
            let saved=root.appendingPathComponent("chat-save.txt")
            try await desktop.saveToMac(privateFile,to:saved)
            guard try Data(contentsOf:saved)==chat,board.changeCount==revision else{fail("standalone download")}
            do {try await desktop.saveToMac(attachment,to:saved);fail("overwrote existing file")} catch {}
            guard try Data(contentsOf:saved)==chat else{fail("existing file changed")}
            let refused=root.appendingPathComponent("chat-denied.txt")
            do {try await desktop.saveToMac(forged,to:refused);fail("forged chat download")} catch {}
            guard !fm.fileExists(atPath:refused.path),!(await desktop.copyToMac([attachment,forged])),
                  !(await desktop.copyToMac([attachment,attachment])),board.changeCount==revision
            else{fail("partially published clipboard batch")}
            guard await desktop.copyToMac([attachment,privateFile]),urls().map({$0.lastPathComponent})==[attachment.name,privateFile.name],
                  try urls().map({try Data(contentsOf:$0)})==[exchange,chat] else{fail("mixed GET and POST")}
        } catch {fail("chat file transfer")}
        print("OK fingerprint-only chat attachment, download, no overwrite, forged and partial batch rejection")

        // The smoke app stays in the background. Exercise the same stale-view
        // check without taking focus from the person running the test.
        let owner=desktop.deskApp,revision=board.changeCount
        desktop.deskApp=nil
        let stale=await desktop.copyToMac([attachment])
        desktop.deskApp=owner
        guard !stale,board.changeCount==revision else{fail("detached view copy")}
        for changeBoard in [false,true] {
            let task=Task { await desktop.copyToMac([attachment]) }
            for _ in 0..<100 where !desktop.copyingFiles {await Task.yield()}
            guard desktop.copyingFiles else{fail("missing in-flight transfer")}
            if changeBoard {board.clearContents();board.setString("newer",forType:.string)}
            else {clip.cancel()}
            let current=board.changeCount
            guard !(await task.value),board.changeCount==current else{fail("stale copy replaced newer input")}
        }
        print("OK detached view, superseded gesture and independent pasteboard change rejected")
    }
    private func testMountedClipboard(_ view:DeskWebView) async {
        guard let server=view.server,let clip=view.clipboard else{fail("missing mounted test desktop")}
        let uri="file:///config/xwechat_files/wxid_fixture/msg/file/2026-12/%E8%81%8A%E5%A4%A9%E9%99%84%E4%BB%B6%2001.txt"
        let bytes=Data("wxdesk-chat-file".utf8)
        let base=root.appendingPathComponent("mock-mount",isDirectory:true)
        let month=base.appendingPathComponent("2026-12",isDirectory:true)
        let file=month.appendingPathComponent("聊天附件 01.txt")
        do {
            try FileManager.default.createDirectory(at:month,withIntermediateDirectories:true)
            try bytes.write(to:file)
            guard let folder=MountedFolder(root:base,allowLocalForTesting:true),
                  let item=DeskAttachment(clipboardURI:uri,server:server),!view.mounted.configured
            else{fail("mount fixture")}
            view.mounted.fixture(folder)
            guard await view.mounted.verifiedURL(uri,file:item,view:view)?.path==file.path else{fail("paired authorization for mounted file")}
            func fetch() {
                clip.copyFromChat(view,readOnly:true)
                view.callAsyncJavaScript("testFrame.testPreview(uri);return true",
                    arguments:["uri":uri],in:nil,in:.page,completionHandler:nil)
            }
            func selected()->URL? {
                let urls=clip.board.readObjects(forClasses:[NSURL.self],options:[.urlReadingFileURLsOnly:true]) as? [NSURL]
                return urls?.first as URL?
            }
            fetch()
            await wait("clipboard points to matching mounted file without staging a copy"){
                selected()?.path==file.path
            }
            try Data(repeating:65,count:bytes.count).write(to:file)
            guard await view.mounted.verifiedURL(uri,file:item,view:view)==nil else{fail("wrong mounted content accepted")}
            fetch()
            await wait("same-size wrong file falls back to authenticated transfer"){
                guard let url=selected(),url.path != file.path else{return false}
                return (try? Data(contentsOf:url))==bytes
            }
            try FileManager.default.moveItem(at:base,to:root.appendingPathComponent("disconnected"))
            guard await view.mounted.verifiedURL(uri,file:item,view:view)==nil else{fail("stale mount")}
            view.mounted.clear()
            guard !view.mounted.configured else{fail("forget folder")}
            print("OK disconnected share and forget action")
        }catch{fail("mounted clipboard")}
    }

    func run(_ app:DeskApp) async {
        await wait("entry window visible"){app.window.isVisible && app.window.contentView===app.login}
        app.window.title="工作台本机测试"
        capture(app.login,"entry.png")
        guard let bytes=try? Data(contentsOf:root.appendingPathComponent("config.json")),
              let config=(try? JSONSerialization.jsonObject(with:bytes)) as? [String:String],
              let url=config["url"],let code=config["code"],url.hasPrefix("http://127.0.0.1:"),
              let lan=config["lanUrl"],lan.hasPrefix("http://127.0.0.1:"),
              let port=URL(string:lan)?.port else {fail("config")}
        guard app.login.address.stringValue == (try? Endpoint(url))?.origin,
              app.login.code.stringValue.isEmpty,app.web==nil else {fail("server prefill")}
        print("OK validated -server address without credentials or auto-login")
        await minimizeAndReopen(app)
        guard app.login.address.stringValue == (try? Endpoint(url))?.origin,
              app.login.code.stringValue.isEmpty,app.joining==nil else {fail("restored login state")}
        func address(_ value:String) {
            app.login.address.stringValue=value
            app.login.controlTextDidChange(Notification(name:NSControl.textDidChangeNotification,object:app.login.address))
        }
        func selectPassword() {
            let control=app.login.method
            guard control.isEnabled(forSegment:1) else {fail("password unavailable")}
            control.selectedSegment=1
            guard control.sendAction(control.action,to:control.target),app.login.usesPassword else {fail("method change")}
        }
        // UI-only checks, never issue network requests to these addresses.
        address("10.8.0.9")
        guard !app.login.usesPassword else {fail("default method")}
        selectPassword()
        app.login.code.stringValue="disposable"
        for text in ["https://nas.example.test", "https://192.168.1.9", "http://203.0.113.1"] {
            address(text)
            guard !app.login.method.isEnabled(forSegment:1),!app.login.usesPassword,
                  app.login.code.stringValue.isEmpty else {fail("external password gate")}
        }
        // The test adapter exits if the client sends a password on this route.
        do {
            _ = try await Pairing.connect(Endpoint(url),"simulated-only",password:true)
            fail("unverified entry")
        } catch let notice as Notice {
            guard notice.errorDescription?.contains("未开放") == true else {fail("preflight")}
        } catch {fail("preflight network")}
        print("OK private IP and server capability required")
        address(url)
        app.login.code.stringValue=code
        app.begin()
        await wait("native pairing"){
            if app.web==nil && app.joining==nil {self.fail("connect error")}
            return app.web != nil
        }
        guard let view=app.web else{fail("missing view")}
        // A fully occluded WKWebView pauses the stream before it can load.
        if ProcessInfo.processInfo.environment["WXDESK_VISIBLE_TEST"]=="1" {
            app.window.level = .floating
            app.window.collectionBehavior.insert(.moveToActiveSpace)
            app.window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps:true)
        }else{
            app.window.orderFrontRegardless()
        }
        guard !view.configuration.websiteDataStore.isPersistent else {fail("persistent storage")}
        guard app.rememberedOrigin == (try? Endpoint(url))?.origin else {fail("saved server")}
        func js(_ expression:String)async->Bool{
            (try? await view.evaluateJavaScript(expression)) as? Bool == true
        }
        await wait("private WebKit + embedded desktop"){
            if !app.window.occlusionState.contains(.visible) {app.window.orderFrontRegardless()}
            return await js("Boolean(document.querySelector('#workspace:not([hidden]) #screen iframe')?.contentDocument?.getElementById('mock-screen'))")
        }
        await wait("Mac and owner both signed in, owner-only controls hidden"){
            await js("document.querySelector('#session-number')?.textContent==='2' && document.getElementById('pair').hidden && document.getElementById('lock-all').hidden")
        }
        await wait("desktop receives an independent browser controller ID"){
            await js("new RegExp('^[0-9a-f]{32}$').test(document.querySelector('#screen iframe').contentWindow.sessionStorage.getItem('selkies_tab_id'))")
        }
        guard let menu=NSApp.mainMenu?.items.compactMap({ $0.submenu }).first(where: { $0.title=="画面" }),
              let sharp=menu.item(withTitle:"自动适配并高清"),let smooth=menu.item(withTitle:"流畅")
              else {fail("native display menu")}
        guard let full=NSApp.windowsMenu?.item(withTitle:"进入全屏") else {fail("full screen menu")}
        guard full.keyEquivalent=="f",full.keyEquivalentModifierMask==[.command,.control],
              app.validateMenuItem(full) else {fail("full screen shortcut")}
        await wait("bundled controller works without a server display script"){
            guard sharp.isEnabled && sharp.state == .on && smooth.state == .off else{return false}
            return await js("""
            (() => {
              const frame = document.querySelector('#screen iframe');
              if (!frame || document.querySelector('script[src*="display.js"]') ||
                  frame.contentWindow.wxdeskDisplay || window.wxdeskDisplay?.getMode() !== 'sharp') return false;
              window.probeFrameDocument = frame.contentDocument;
              const settings = frame.contentWindow.received?.filter(e => e.type === 'settings');
              return settings?.length === 1 && settings[0].settings.video_lossless_still === true;
            })()
            """)
        }
        for commandW in [false,true] {
            await minimizeAndReopen(app,commandW:commandW)
            let result=try? await view.callAsyncJavaScript("""
                const response=await fetch('/app/wxdesk/api/status',{cache:'no-store',signal:AbortSignal.timeout(5000)});
                const status=await response.json();
                const frame=document.querySelector('#workspace:not([hidden]) #screen iframe');
                return response.ok && status.unlocked && status.ready && status.sessionCount===2 &&
                    !!window.probeFrameDocument && frame?.contentDocument===window.probeFrameDocument &&
                    !!frame.contentDocument.getElementById('mock-screen');
                """,contentWorld:.page)
            guard result as? Bool == true else {fail("lost session or reloaded stream on Dock reopen")}
            print("OK same authenticated session and original stream document after Dock reopen")
        }
        for size in [NSSize(width:720,height:470), NSSize(width:920,height:640)] {
            app.window.setContentSize(size)
            await wait("web view and stream fill the resized content area"){
                guard view.bounds.size == size else{return false}
                return await js("""
                (() => {
                  const frame = document.querySelector('#screen iframe'), screen = document.querySelector('#screen');
                  return innerWidth === \(Int(size.width)) && innerHeight === \(Int(size.height)) &&
                    frame.contentDocument === window.probeFrameDocument &&
                    frame.clientWidth === screen.clientWidth && frame.clientHeight === screen.clientHeight &&
                    frame.clientWidth === innerWidth && Math.abs(frame.getBoundingClientRect().bottom - innerHeight) < 1 &&
                    frame.contentWindow.received.filter(e => e.type === 'settings').length === 1;
                })()
                """)
            }
        }
        for (choice,mode,count) in [(smooth,"smooth",2),(sharp,"sharp",3)] {
            menu.performActionForItem(at:menu.index(of:choice))
            await wait("native \(mode) option changes the same stream once"){
                guard choice.state == .on else{return false}
                return await js("""
                (() => {
                  const frame = document.querySelector('#screen iframe');
                  const events = frame.contentWindow.received;
                  return window.wxdeskDisplay.getMode() === '\(mode)' && frame.contentDocument === window.probeFrameDocument &&
                    events.filter(e => e.type === 'settings').length === \(count) &&
                    events.filter(e => e.type === 'setUseCssScaling').at(-1).value === \(mode == "smooth");
                })()
                """)
            }
        }
        guard await js("""
            (() => {
              const tab=document.getElementById('tool-tab'),bar=document.getElementById('desk-tools');
              const frame=document.querySelector('#screen iframe');
              if(tab.hidden || getComputedStyle(bar).visibility!=='hidden' || frame.clientHeight!==innerHeight)return false;
              tab.click();
              if(getComputedStyle(bar).visibility!=='visible' || frame.clientHeight!==innerHeight)return false;
              tab.click();return true;
            })()
            """) else {fail("floating toolbar")}
        print("OK chat-only mode with no geometry change on menu toggle")
        app.files()
        await wait("file listing"){await js("Boolean(document.querySelector('#help[open] #file-list a[download]'))")}
        guard let desktop=view as? DeskWebView,let endpoint=app.endpoint else {fail("missing desktop")}
        let path=endpoint.origin+"/app/wxdesk/api/files/download?box=inbox&name="
        for link in ["https://other.invalid/app/wxdesk/api/files/download?box=inbox&name=x",path+"%2Fprivate",path+"..",path+"%00file",path+"a&name=x"] {
            if DeskAttachment(link,server:endpoint) != nil {fail("unsafe drag link")}
        }
        await wait("Finder drag handle on visible NAS row"){desktop.visibleHandles>0}
        let promised=root.appendingPathComponent("from-promise.txt")
        do {
            try await desktop.testDrop(to:promised)
            guard try Data(contentsOf:promised)==Data("wxdesk-test".utf8) else{fail("promise data")}
            do {try await desktop.testDrop(to:promised);fail("promise overwrite")} catch {}
            print("OK promised download, origin, path and no-overwrite checks")
        } catch {print(error.localizedDescription);fail("promise write")}
        await testFileTransfers(desktop,root:root)
        _=await js("document.querySelector('#file-list a[download]').click(); true")
        await wait("download delegate + byte check"){(try? Data(contentsOf:self.destination))==Data("wxdesk-test".utf8)}
        do {try Data("send-check".utf8).write(to:upload,options:.withoutOverwriting)} catch {fail("test upload")}
        _=await js("document.getElementById('choose-file').click(); true")
        await wait("upload + outbox refresh"){await js("document.querySelector('#file-list')?.textContent.includes('测试上传.txt')===true")}
        _=await js("document.querySelector('#close-help').click(); true")
        await wait("drawer closed, native handles removed"){desktop.visibleHandles==0}
        guard await js("""
          (() => {
            const child=document.querySelector('#screen iframe').contentWindow;
            child.clipboard_enabled=true; child.sent=[]; child.webrtcInput={send:s=>child.sent.push(s)};
            const c=child.document.createElement('canvas'); c.width=320; c.height=240; c.id='videoCanvas';
            c.getContext('2d').fillRect(0,0,320,240);child.document.body.append(c);
            const dt=new DataTransfer();
            for(const name of ['拖放 1.txt','拖放+2.txt'])dt.items.add(new File(['test-drop'],name));
            c.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
            return true;
          })()
          """) else {fail("drop setup")}
        await wait("multi-file drop inside stream + ordered file paste without Enter"){
            await js("""
                (() => {
                  const a=document.querySelector('#screen iframe').contentWindow.sent;
                  if(a.length!==5||!a[0].startsWith('cb,text/uri-list,'))return false;
                  const files=decodeURIComponent(atob(a[0].split(',')[2]));
                  return files.includes('/待发送/拖放 1.txt') && files.includes('/待发送/拖放+2.txt') &&
                     a.slice(1).join(' ')==='kd,65507 kd,118 ku,118 ku,65507' && !document.querySelector('#help').open;
                })()
                """)
        }
        app.captureChat()
        await wait("screenshot action covers the remote frame only"){await js("document.querySelector('#shot').open")}
        guard await js("""
            (() => {
               const a=document.querySelector('#screen iframe').contentWindow.sent;
               const canvas=document.querySelector('#shot canvas'),r=canvas.getBoundingClientRect();
               canvas.setPointerCapture=()=>{};
               for(const [name,x] of [['pointerdown',5],['pointermove',40],['pointerup',80]])
                 canvas.dispatchEvent(new PointerEvent(name,{clientX:r.x+x,clientY:r.y+x,button:0}));
               return !document.querySelector('#shot').open && a[5]?.startsWith('cb,image/png,iVBOR') &&
                  a.slice(6).join(' ')==='kd,65507 kd,118 ku,118 ku,65507';
            })()
            """) else {fail("capture selection")}
        print("OK screenshot crop + ordered image paste without Enter")
        let clip=desktop.clipboard!
        defer {clip.board.releaseGlobally()}
        await wait("clipboard bridge detects the controller"){clip.inChat}
        guard await js("""
            (() => {
                window.testFrame=document.querySelector('#screen iframe').contentWindow;
                testFrame.sent=[];testFrame.testPreview("unwanted");
                return true;
            })()
            """) else {fail("clipboard fixture")}
        try? await Task.sleep(nanoseconds:180_000_000)
        guard clip.board.string(forType:.string)==nil else {fail("unarmed copy")}
        clip.copyFromChat(desktop)
        await wait("copy requests current selection once"){await js("testFrame.sent.join(' ')==='kd,65507 kd,99 ku,99 ku,65507 REQUEST_CLIPBOARD'")}
        _=await js("testFrame.testPreview('复制测试\\n🍵');true")
        await wait("UTF-8 chat text arrives on the isolated native pasteboard"){clip.board.string(forType:.string)=="复制测试\n🍵"}
        clip.copyFromChat(desktop,readOnly:true)
        _=await js("testFrame.testPreview('ignore',{secret:true});testFrame.testPreview('also ignore');true")
        try? await Task.sleep(nanoseconds:170_000_000)
        guard clip.board.string(forType:.string)=="复制测试\n🍵" else {fail("secret or repeated write")}
        clip.copyFromChat(desktop,readOnly:true)
        _=await js("testFrame.testPreview('partial',{truncated:true});true")
        try? await Task.sleep(nanoseconds:170_000_000)
        guard clip.board.string(forType:.string)=="复制测试\n🍵" else {fail("truncated write")}
        clip.copyFromChat(desktop,readOnly:true)
        _=await js("testFrame.testPreview('再复制');true")
        await wait("manual clipboard pull"){clip.board.string(forType:.string)=="再复制"}
        _=await js("testFrame.sent=[];true")
        guard clip.pasteIntoChat(desktop) else {fail("paste into chat")}
        await wait("explicit text paste without Enter"){
            await js("testFrame.sent[0]?.startsWith('cw,') && testFrame.sent.slice(1).join(' ')==='kd,65507 kd,118 ku,118 ku,65507'")
        }
        guard await js("""
          (() => {
            const w=testFrame, canvas=w.document.querySelector('#videoCanvas');
            w.selkiesTransport=new w.EventTarget();
            w.mockWire=data=>w.selkiesTransport.dispatchEvent(new w.MessageEvent('message',{data}));
            w.png=canvas.toDataURL('image/png').split(',')[1];
            w.single='clipboard_binary,image/png,'+w.png;
            return true;
          })()
        """) else {fail("fake clipboard transport")}
        let original=clip.board.changeCount
        _=await js("testFrame.mockWire(testFrame.single);true")
        try? await Task.sleep(nanoseconds:90_000_000)
        guard clip.board.changeCount==original else{fail("unsolicited remote image")}
        clip.copyFromChat(desktop,readOnly:true)
        _=await js("testFrame.mockWire('clipboard_secret');testFrame.mockWire(testFrame.single);true")
        try? await Task.sleep(nanoseconds:120_000_000)
        guard clip.board.changeCount==original else{fail("secret image")}
        clip.copyFromChat(desktop,readOnly:true)
        _=await js("testFrame.mockWire('clipboard_reply,cr');testFrame.mockWire(testFrame.single);true")
        await wait("manual remote PNG on isolated pasteboard"){
            guard let raw=clip.board.data(forType:.png),let image=NSBitmapImageRep(data:raw) else{return false}
            return image.pixelsWide==320 && image.pixelsHigh==240
        }
        guard let png=clip.board.data(forType:.png),
              ClipboardImage.png(mime:"image/jpeg",data:png)==nil,
              ClipboardImage.png(mime:"image/png",data:png.dropLast())==nil else{fail("spoofed or partial image")}
        let before=clip.board.changeCount
        clip.copyFromChat(desktop)
        _=await js("testFrame.mockWire('clipboard_start,image/png,20');testFrame.mockWire('clipboard_data,YWJj');testFrame.mockWire('clipboard_finish');true")
        try? await Task.sleep(nanoseconds:160_000_000)
        guard clip.board.changeCount==before else{fail("bad chunk length")}
        _=await js("testFrame.selkiesTransport=new testFrame.EventTarget();true")
        clip.copyFromChat(desktop)
        _=await js("""
          (() => {
            const w=testFrame;
            w.mockWire('clipboard_start,image/png,'+atob(w.png).length);
            w.mockWire('clipboard_data,'+w.png.slice(0,128));
            w.mockWire('clipboard_data,'+w.png.slice(128));
            w.mockWire('clipboard_finish');
            return true;
          })()
        """)
        await wait("reconnected socket + split image on pasteboard"){
            clip.board.changeCount != before && clip.board.data(forType:.png) != nil
        }
        // A synthetic Qt-style clipboard bitmap, advertised by the remote desktop as PNG.
        let beforeBitmap=clip.board.changeCount
        clip.copyFromChat(desktop,readOnly:true)
        guard await js("""
          (() => {
            const w=testFrame, bytes=new Uint8Array(54+796*1052*3), header=new DataView(bytes.buffer);
            header.setUint16(0,0x4d42,true);
            for (const [i,n] of [[2,bytes.length],[10,54],[14,40],[18,796],[22,1052],[34,bytes.length-54]])
                header.setUint32(i,n,true);
            header.setUint16(26,1,true);header.setUint16(28,24,true);
            bytes[54]=255;
            w.mockWire('clipboard_start,image/png,'+bytes.length);
            for(let i=0;i<bytes.length;i+=16383)
                w.mockWire('clipboard_data,'+btoa(String.fromCharCode(...bytes.subarray(i,i+16383))));
            w.mockWire('clipboard_finish');
            return true;
          })()
        """) else{fail("clipboard bitmap fixture")}
        await wait("154 chunks of BMP announced as PNG normalized onto isolated pasteboard"){
            guard clip.board.changeCount != beforeBitmap,let raw=clip.board.data(forType:.png),
                  let image=NSBitmapImageRep(data:raw) else{return false}
            return image.pixelsWide==796 && image.pixelsHigh==1052 && raw.starts(with:[137,80,78,71])
        }
        guard let window=app.window as? ChatWindow else{fail("native window")}
        window.makeKeyAndOrderFront(nil)
        if ProcessInfo.processInfo.environment["WXDESK_VISIBLE_TEST"]=="1" {
            NSApp.activate(ignoringOtherApps:true)
            await wait("test window receives native events"){window.isKeyWindow && NSApp.isActive}
        }
        func requestDownload(_ action:String="下载到本机…"){
            clip.contextClick()
            window.offerDownload(desktop,at:NSPoint(x:350,y:310))
            guard let button=desktop.subviews.compactMap({$0 as? NSButton}).first(where:{$0.title==action}),
                  let parent=desktop.superview,desktop.hitTest(parent.convert(NSPoint(x:button.frame.midX,y:button.frame.midY),from:desktop))===button
            else{fail("right click button")}
            button.performClick(nil)
            tapRemote()
        }
        func tapRemote(){
            // Deliver only to the synthetic app window, never via system input.
            // A WebKit pointerdown must open the receive window without any
            // programmatic copy shortcut or injected click in the iframe.
            for type in [NSEvent.EventType.leftMouseDown,.leftMouseUp] {
                guard let event=NSEvent.mouseEvent(with:type,location:NSPoint(x:window.frame.width/2,y:window.frame.height/2),
                    modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,
                    windowNumber:window.windowNumber,context:nil,eventNumber:0,clickCount:1,pressure:1)
                else{fail("fixture mouse event")}
                window.sendEvent(event)
            }
        }
        let downloadRevision=clip.board.changeCount
        _=await js("""
            testFrame.sent=[];
            testFrame.trustedClicks=0;
            testFrame.addEventListener('pointerdown',e=>{
                if(e.isTrusted && e.button===0){
                    testFrame.trustedClicks++;
                    if(testFrame.wantPNG)testFrame.mockWire(testFrame.single);
                    else testFrame.testPreview('file:///config/xwechat_files/wxid_fixture/msg/file/2026-12/%E8%81%8A%E5%A4%A9%E9%99%84%E4%BB%B6%2001.txt');
                }
            });
            testFrame.wantPNG=true;true
        """)
        requestDownload()
        await wait("trusted pointer click delivered to mock remote menu"){await js("testFrame.trustedClicks===1")}
        await wait("native menu image save without replacing clipboard"){
            let dest=self.root.appendingPathComponent("saved.png")
            guard let data=try? Data(contentsOf:dest),let image=NSBitmapImageRep(data:data) else{return false}
            return image.pixelsWide==320 && image.pixelsHigh==240 && clip.board.changeCount==downloadRevision
        }
        _=await js("testFrame.wantPNG=false;true")
        requestDownload()
        await wait("native menu attachment to local destination via fingerprint"){
            let dest=self.root.appendingPathComponent("saved-attachment.txt")
            return (try? Data(contentsOf:dest))==Data("wxdesk-chat-file".utf8) && clip.board.changeCount==downloadRevision
        }
        guard !LocalPreview.supports("note.command"),!LocalPreview.supports("test.app"),LocalPreview.supports("报告.PDF") else{fail("preview types")}
        requestDownload("在 Mac 预览")
        await wait("Quick Look preview without replacing clipboard"){
            guard let path=desktop.localPreview.item,desktop.localPreview.panel?.isVisible==true else{return false}
            return (try? Data(contentsOf:path))==Data("wxdesk-chat-file".utf8) && clip.board.changeCount==downloadRevision
        }
        guard let path=desktop.localPreview.item else{fail("preview item")}
        desktop.localPreview.close()
        guard desktop.localPreview.item==nil,!FileManager.default.fileExists(atPath:path.path) else{fail("preview cleanup")}
        guard await js("testFrame.sent.length===0") else{fail("local menu sent an unsolicited remote command")}
        print("OK preview cleanup on close, trusted click without simulated remote commands")
        await testMountedClipboard(desktop)
        window.makeKeyAndOrderFront(nil)
        let boardBeforeOpen=clip.board.changeCount
        let rootURL=self.root.appendingPathComponent("mounted-dav",isDirectory:true)
        let sample=rootURL.appendingPathComponent(String(repeating:"b",count:32)+".txt")
        let content=Data("wxdesk-chat-file".utf8)
        try? FileManager.default.createDirectory(at:rootURL,withIntermediateDirectories:true)
        try? content.write(to:sample)
        for suffix in ["command","pdf","app"] {
            let item=AttachmentEvent(id:String(repeating:"a",count:32),
                uri:"file:///config/xwechat_files/wxid_fixture/msg/file/2026-12/sample."+suffix,size:Int64(content.count),at:1)
            guard !item.accepts(content) else{fail("unsafe file type")}
        }
        desktop.drive.cancelGesture()
        desktop.drive.click()
        guard desktop.drive.testOpened==nil else{fail("unexpected launch without mouse")}
        for mode in ["fallback","mounted"] {
            if mode=="mounted" {desktop.drive.testRoot=rootURL}
            _=await js("window.armed=false;fetch('/app/wxdesk/mock-open?"+mode+"',{method:'POST'}).then(r=>window.armed=r.ok);true")
            await wait("ready for native click "+mode){await js("window.armed===true")}
            tapRemote()
            await wait("trusted chat click opens "+mode+" attachment without clipboard"){
                guard let url=desktop.drive.testOpened,clip.board.changeCount==boardBeforeOpen,
                      (try? Data(contentsOf:url))==content else{return false}
                if mode=="mounted" {return url.path==sample.path}
                let attrs=try? FileManager.default.attributesOfItem(atPath:url.path)
                return url.lastPathComponent=="sample.txt" && (attrs?[.posixPermissions] as? NSNumber)?.intValue==0o400
            }
        }
        app.click("lock")
        await wait("server lock"){await js("Boolean(document.querySelector('#gate:not([hidden]) #code-field:not([hidden])'))")}
        app.disconnect()
        guard app.web==nil && app.login.code.stringValue.isEmpty && !sharp.isEnabled else {fail("disconnect")}
        print("OK detached")
        address(lan)
        app.login.code.stringValue=code
        selectPassword()
        guard app.login.code.stringValue.isEmpty else {fail("credential carried across methods")}
        app.login.code.stringValue=" 仅供测试 A1-\(port) "
        app.begin()
        guard app.login.code.stringValue.isEmpty else {fail("password retained")}
        await wait("OpenVPN password and direct paired cookie"){
            if app.web==nil && app.joining==nil {self.fail("LAN login")}
            guard let direct=app.web else {return false}
            let store=direct.configuration.websiteDataStore
            let cookies=await store.httpCookieStore.allCookies()
            return !store.isPersistent && cookies.contains(where:{$0.name=="wxdesk_lan_paired" && $0.isHTTPOnly})
        }
        await wait("direct desktop after password login"){
            guard let direct=app.web else {return false}
            let check="Boolean(document.querySelector('#workspace:not([hidden]) #screen iframe')?.contentDocument?.getElementById('mock-screen'))"
            return (try? await direct.evaluateJavaScript(check)) as? Bool == true
        }
        guard app.rememberedOrigin == (try? Endpoint(lan))?.origin else {fail("last successful address")}
        await wait("new gateway and bundled controller coexist without duplicate updates"){
            guard let direct=app.web else{return false}
            let check="""
            (() => {
              const frame = document.querySelector('#screen iframe');
              const received = frame.contentWindow.received;
              if (!document.querySelector('script[src*="display.js"]') ||
                  received?.filter(e => e.type === 'settings').length !== 1) return false;
              window.wxdeskDisplay.setMode('smooth');
              return true;
            })()
            """
            return (try? await direct.evaluateJavaScript(check)) as? Bool == true
        }
        await wait("page choice updates native menu"){
            guard let direct=app.web,smooth.state == .on,sharp.state == .off else{return false}
            let check="document.querySelector('#screen iframe').contentWindow.received.filter(e => e.type === 'settings').length === 2"
            return (try? await direct.evaluateJavaScript(check)) as? Bool == true
        }
        // Opt in because this test switches Spaces and waits for the idle timeout.
        if ProcessInfo.processInfo.environment["WXDESK_WINDOW_TEST"]=="1" {
            guard let direct=app.web else{fail("missing desktop before long minimize")}
            await minimizeAndReopen(app,waitForMediaPause:true)
            await wait("desktop restored after 36 seconds in Dock"){
                let check="Boolean(document.querySelector('#workspace:not([hidden]) #screen iframe')?.contentDocument?.getElementById('mock-screen'))"
                guard app.web===direct else {return false}
                return (try? await direct.evaluateJavaScript(check)) as? Bool == true
            }
            app.window.toggleFullScreen(nil)
            await wait("full screen ready"){full.title=="退出全屏" && app.window.styleMask.contains(.fullScreen)}
            await minimizeAndReopen(app,commandW:true)
            await minimizeAndReopen(app)
        }
        app.disconnect()
        guard app.login.code.stringValue.isEmpty && !app.login.usesPassword else {fail("password reset")}
        exit(0)
    }
}
#endif
