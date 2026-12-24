#if WXDESK_SMOKE
import AppKit
import WebKit

@MainActor final class SmokeProbe {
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
    func run(_ app:DeskApp) async {
        try? await Task.sleep(nanoseconds:280_000_000)
        capture(app.login,"entry.png")
        guard let bytes=try? Data(contentsOf:root.appendingPathComponent("config.json")),
              let config=(try? JSONSerialization.jsonObject(with:bytes)) as? [String:String],
              let url=config["url"],let code=config["code"],url.hasPrefix("http://127.0.0.1:"),
              let lan=config["lanUrl"],lan.hasPrefix("http://127.0.0.1:"),
              let port=URL(string:lan)?.port else {fail("config")}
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
        guard !view.configuration.websiteDataStore.isPersistent else {fail("persistent storage")}
        func js(_ expression:String)async->Bool{
            (try? await view.evaluateJavaScript(expression)) as? Bool == true
        }
        await wait("private WebKit + embedded desktop"){
            await js("Boolean(document.querySelector('#workspace:not([hidden]) #screen iframe')?.contentDocument?.getElementById('mock-screen'))")
        }
        await wait("Mac and owner both signed in, owner-only controls hidden"){
            await js("document.querySelector('#session-number')?.textContent==='2' && document.getElementById('pair').hidden && document.getElementById('lock-all').hidden")
        }
        await wait("desktop receives an independent browser controller ID"){
            await js("new RegExp('^[0-9a-f]{32}$').test(document.querySelector('#screen iframe').contentWindow.sessionStorage.getItem('selkies_tab_id'))")
        }
        app.files()
        await wait("file listing"){await js("Boolean(document.querySelector('#help[open] #file-list a[download]'))")}
        _=await js("document.querySelector('#file-list a[download]').click(); true")
        await wait("download delegate + byte check"){(try? Data(contentsOf:self.destination))==Data("wxdesk-test".utf8)}
        do {try Data("send-check".utf8).write(to:upload,options:.withoutOverwriting)} catch {fail("test upload")}
        _=await js("document.getElementById('choose-file').click(); true")
        await wait("upload + outbox refresh"){await js("document.querySelector('#file-list')?.textContent.includes('测试上传.txt')===true")}
        _=await js("document.querySelector('#close-help').click(); true")
        app.click("lock")
        await wait("server lock"){await js("Boolean(document.querySelector('#gate:not([hidden]) #code-field:not([hidden])'))")}
        app.disconnect()
        guard app.web==nil && app.login.code.stringValue.isEmpty else {fail("disconnect")}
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
        app.disconnect()
        guard app.login.code.stringValue.isEmpty && !app.login.usesPassword else {fail("password reset")}
        exit(0)
    }
}
#endif
