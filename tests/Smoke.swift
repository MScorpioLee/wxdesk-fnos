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
              let url=config["url"],let code=config["code"],url.hasPrefix("http://127.0.0.1:") else {fail("config")}
        app.login.address.stringValue=url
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
        exit(0)
    }
}
#endif
