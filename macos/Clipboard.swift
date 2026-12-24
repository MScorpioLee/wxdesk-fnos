import AppKit
import WebKit

// A page can report clipboard *changes* but cannot authorize a local write.
// Only a native copy gesture offers one short-lived, foreground-only write.
@MainActor final class ChatWindow:NSWindow {
    var chatView:DeskWebView? {
        guard let view=contentView as? DeskWebView,view.isCurrent,view.clipboard.inChat,
              isKeyWindow,attachedSheet==nil, let responder=firstResponder as? NSView,
              responder===view || responder.isDescendant(of:view) else {return nil}
        return view
    }
    override func performKeyEquivalent(with event:NSEvent)->Bool {
        let mods=event.modifierFlags.intersection([.command,.control,.option,.shift])
        if event.type == .keyDown, mods == .command,let view=chatView {
            switch event.charactersIgnoringModifiers?.lowercased(){
            case "c": view.clipboard.copyFromChat(view);return true
            case "v": if view.clipboard.pasteIntoChat(view){return true}
            default:break
            }
        }
        return super.performKeyEquivalent(with:event)
    }
    override func sendEvent(_ event:NSEvent) {
        if let view=contentView as? DeskWebView,view.isCurrent,let bridge=view.clipboard {
            if event.type == .rightMouseDown || (event.type == .leftMouseDown && event.modifierFlags.contains(.control)) {
                bridge.contextClick()
            } else if event.type == .leftMouseDown {
                bridge.primaryClick()
            } else if event.type == .keyDown && event.modifierFlags.contains(.control)
                        && event.charactersIgnoringModifiers?.lowercased()=="c" && chatView != nil {
                bridge.arm()
            }
        }
        super.sendEvent(event)
    }
    override func resignKey(){
        (contentView as? DeskWebView)?.clipboard.cancel()
        super.resignKey()
    }
}

@MainActor final class ChatClipboard:NSObject,WKScriptMessageHandler {
    #if WXDESK_SMOKE
    let board=NSPasteboard.withUniqueName()
    #else
    private var board:NSPasteboard { .general }
    #endif
    private(set) var inChat=false
    private var contextUntil:TimeInterval=0
    private var until:TimeInterval=0
    private var revision=0
    private var now:TimeInterval {ProcessInfo.processInfo.systemUptime}

    func cancel(){contextUntil=0;until=0}
    func arm(){contextUntil=0;until=now+4;revision=board.changeCount}
    func contextClick(){until=0;contextUntil=now+20}
    func primaryClick(){
        if contextUntil>now {arm()}
        else {cancel()}
    }
    private func validated(_ view:DeskWebView)->Bool{
        guard view.isCurrent,let server=view.server,let url=view.url,server.permits(url),
              url.path==server.base.path else{return false}
        #if WXDESK_SMOKE
        return true
        #else
        return NSApp.isActive && view.window?.isKeyWindow==true && view.window?.attachedSheet==nil
        #endif
    }
    func copyFromChat(_ view:DeskWebView, readOnly:Bool=false){
        guard validated(view) else{return}
        arm()
        let operation=readOnly ? "read" : "copy"
        view.evaluateJavaScript("window.wxdeskClipboard?.\(operation)()"){ [weak self] result,_ in
            if result as? Bool != true {self?.cancel()}
        }
    }
    func pasteIntoChat(_ view:DeskWebView)->Bool {
        guard validated(view),inChat else{return false}
        cancel()
        // No automatic reads on app activation, reconnects, or server messages.
        guard let value=board.string(forType:.string), !value.isEmpty,
              value.utf8.count<=1024*1024 else {return false}
        view.callAsyncJavaScript("return window.wxdeskClipboard?.paste(text)",
                                 arguments:["text":value],in:nil,in:.page,completionHandler:nil)
        return true
    }
    func userContentController(_ controller:WKUserContentController,didReceive message:WKScriptMessage){
        guard message.name=="wxdeskClipboard",let view=message.webView as? DeskWebView,
              view.isCurrent,view.clipboard===self,message.frameInfo.isMainFrame,
              let url=message.frameInfo.request.url,let server=view.server,server.permits(url),
              url.path==server.base.path,let info=message.body as? [String:Any] else{return}
        if let focused=info["focus"] as? Bool {
            inChat=focused
            if !focused {cancel()}
            return
        }
        guard until>now,validated(view),board.changeCount==revision else{return}
        cancel()
        guard let text=info["text"] as? String,!text.isEmpty,text.utf16.count<=262144,
              !text.utf8.contains(0) else{return}
        board.clearContents()
        board.setString(text,forType:.string)
    }

    // The controller posts previews into its own frame even with automatic
    // clipboard synchronization disabled. Never accept an iframe navigation
    // or a sibling's messages. Discard initial content and unarmed broadcasts.
    static let script = #"""
    (() => {
      if(location.pathname!=='/app/wxdesk/')return;
      const root=document.getElementById('workspace'),screen=document.getElementById('screen');
      if(!root || !screen)return;
      const relay=window.webkit.messageHandlers.wxdeskClipboard,origin=location.origin;
      const url=origin+'/app/wxdesk/stream/';
      let current,focused=false,right=0,until=0;
      const seen=new WeakSet();
      function child(){
        const frame=screen.querySelector(':scope > iframe');
        if(document.hidden || root.hidden || document.querySelector('dialog[open]') ||
             !frame || frame.src!==url || frame.hasAttribute('srcdoc')) return;
        try {if(frame.contentWindow.location.href===url)return frame.contentWindow}catch{}
      }
      function active(){
        const w=child();
        if(!w)return false;
        const el=document.activeElement;
        if(el && el!==document.body && el!==w.frameElement && !el.closest('#desk-tools,#tool-tab'))return false;
        const inner=w.document.activeElement;
        if(inner && inner.id!=='overlayInput' && (inner.isContentEditable || inner.matches('input,textarea,select')))return false;
        return true;
      }
      function report(){
        const next=active();
        if(!next){right=until=0}
        if(next!==focused){focused=next;relay.postMessage({focus:next})}
      }
      function want(){until=performance.now()+4000;right=0}
      function attach(){
        const w=child(),doc=w?.document;
        if(doc===current){report();return}
        current=doc;right=until=0;
        report();
        if(!doc || seen.has(doc))return;
        seen.add(doc);
        const valid=()=>current===doc && w===child() && w.document===doc;
        doc.addEventListener('focusin',report,true);
        doc.addEventListener('focusout',()=>queueMicrotask(report),true);
        doc.addEventListener('pointerdown',e=>{
          if(!valid() || !e.isTrusted)return;
          report();
          if(e.button===2 || (e.button===0 && e.ctrlKey)){right=performance.now()+20000;until=0}
          else if(e.button===0 && right>performance.now())want();
          else {right=until=0}
        },true);
        doc.addEventListener('keydown',e=>{
          if(e.isTrusted && valid() && e.ctrlKey && e.code==='KeyC')want();
        },true);
        w.addEventListener('message',event=>{
          if(event.source!==w || event.origin!==origin || event.data?.type!=='clipboardContentUpdate' ||
             performance.now()>until || !valid() || !active())return;
          const {text,secret,truncated,totalLength}=event.data;
          until=0;
          if(secret!==false || truncated!==false || typeof text!=='string' || !text ||
             text.length>262144 || totalLength!==text.length || text.includes('\0')){
            relay.postMessage({cancel:true});return;
          }
          relay.postMessage({text});
        });
      }
      function input(){
        const w=child();
        if(!w || !active() || w.clipboard_enabled===false || typeof w.webrtcInput?.send!=='function')return;
        return w.webrtcInput;
      }
      function chord(channel,key){
        for(const m of ['kd,65507','kd,'+key,'ku,'+key,'ku,65507'])channel.send(m);
      }
      window.wxdeskClipboard=Object.freeze({
        copy(){
          const channel=input();if(!channel)return false;
          want();chord(channel,99);
          channel.send('REQUEST_CLIPBOARD');
          return true;
        },
        read(){
          const channel=input();if(!channel)return false;
          want();channel.send('cr');return true;
        },
        paste(text){
          const channel=input();if(!channel || !text)return false;
          until=right=0;
          const bytes=new TextEncoder().encode(text),chunk=16383;
          const encode=data=>btoa(String.fromCharCode(...data));
          if(bytes.length<=chunk)channel.send('cw,'+encode(bytes));
          else {
            const id=crypto.getRandomValues(new Uint32Array(1))[0]>>>1;
            channel.send('cws,'+id+','+bytes.length);
            for(let i=0;i<bytes.length;i+=chunk)channel.send('cwd,'+id+','+encode(bytes.subarray(i,i+chunk)));
            channel.send('cwe,'+id);
          }
          chord(channel,118);return true;
        }
      });
      document.addEventListener('focusin',report,true);
      document.addEventListener('visibilitychange',attach);
      window.addEventListener('blur',()=>{until=right=0});
      screen.addEventListener('load',attach,true);
      new MutationObserver(attach).observe(root,{subtree:true,childList:true,attributes:true,attributeFilter:['open','hidden']});
      attach();
    })();
    """#
}

extension DeskApp {
    @objc func pullClipboard(){
        guard let view=web as? DeskWebView else{return}
        view.clipboard.copyFromChat(view,readOnly:true)
    }
}
