import AppKit
import WebKit

// A page can report clipboard *changes* but cannot authorize a local write.
// Only a native copy gesture offers one short-lived, foreground-only write.
@MainActor final class ChatWindow:NSWindow {
    private var actions=[NSButton]()
    private func hideDownload(){
        actions.forEach{$0.removeFromSuperview()}
        actions.removeAll()
    }
    // These native controls leave the Linux menu intact. The user selects
    // Copy there, so we never guess remote coordinates or read chat text.
    func offerDownload(_ view:DeskWebView,at point:NSPoint){
        hideDownload()
        let p=view.convert(point,from:nil)
        guard view.bounds.contains(p) else{return}
        var choices=[("下载到本机…","arrow.down.to.line"),("在 Mac 预览","eye")]
        if view.mounted.configured {choices.append(("在 Finder 显示","folder"))}
        for (title,icon) in choices {
            let button=NSButton(title:title,target:self,action:#selector(actionClicked(_:)))
            button.bezelStyle = .rounded
            button.image=NSImage(systemSymbolName:icon,accessibilityDescription:nil)
            button.imagePosition = .imageLeading
            button.toolTip="然后在微信菜单点「复制」"
            button.sizeToFit()
            actions.append(button)
        }
        let width=actions.reduce(CGFloat(0)){$0+$1.frame.width}
        var x=max(6,min(p.x-width-8,view.bounds.width-width-6))
        for button in actions {
            let y=p.y+(view.isFlipped ? -button.frame.height-10 : 10)
            button.setFrameOrigin(NSPoint(x:x,y:max(6,min(y,view.bounds.height-button.frame.height-6))))
            view.addSubview(button,positioned:.above,relativeTo:nil)
            x+=button.frame.width
        }
        DispatchQueue.main.asyncAfter(deadline:.now()+20){ [weak self,weak button=actions.first] in
            if let self,let button,self.actions.first===button {self.hideDownload()}
        }
    }
    @objc private func actionClicked(_ button:NSButton){
        guard let index=actions.firstIndex(of:button),let view=contentView as? DeskWebView else{return}
        hideDownload()
        view.clipboard.requestFile(view,action:[.save,.preview,.reveal][index])
    }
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
            if event.type == .leftMouseDown || event.type == .rightMouseDown || event.type == .keyDown {
                view.drive.cancelGesture()
            }
            if event.type == .leftMouseUp && event.modifierFlags.intersection([.control,.command,.option,.shift]).isEmpty,
               view.bounds.contains(view.convert(event.locationInWindow,from:nil)),attachedSheet==nil,bridge.inChat {
                view.drive.mouseUp()
            }
            if event.type == .rightMouseDown || (event.type == .leftMouseDown && event.modifierFlags.contains(.control)) {
                bridge.contextClick()
                if bridge.inChat,attachedSheet==nil {offerDownload(view,at:event.locationInWindow)}
            } else if event.type == .leftMouseDown {
                if actions.contains(where:{$0.bounds.contains($0.convert(event.locationInWindow,from:nil))}){
                    super.sendEvent(event)
                    return
                }
                hideDownload()
                bridge.primaryClick(view)
            } else if event.type == .keyDown && event.keyCode==53 {
                hideDownload()
                bridge.cancel()
            } else if event.type == .keyDown && event.modifierFlags.contains(.control)
                        && event.charactersIgnoringModifiers?.lowercased()=="c" && chatView != nil {
                bridge.arm()
            }
        }
        super.sendEvent(event)
    }
    override func resignKey(){
        hideDownload()
        (contentView as? DeskWebView)?.drive.cancelGesture()
        (contentView as? DeskWebView)?.clipboard.cancel()
        super.resignKey()
    }
}

@MainActor final class ChatClipboard:NSObject,WKScriptMessageHandler {
    #if WXDESK_SMOKE
    let board=NSPasteboard.withUniqueName()
    #else
    var board:NSPasteboard { .general }
    #endif
    private(set) var inChat=false
    private var contextUntil:TimeInterval=0
    private var until:TimeInterval=0
    private var revision=0
    private(set) var generation:UInt64=0
    private var receiving=false
    private var decoding=false
    enum Intent {case copy,save,preview,reveal}
    private var intent=Intent.copy
    private var now:TimeInterval {ProcessInfo.processInfo.systemUptime}

    func cancel(){contextUntil=0;until=0;receiving=false;intent = .copy;generation &+= 1}
    func arm(){cancel();until=now+4;revision=board.changeCount}
    func contextClick(){cancel();contextUntil=now+20}
    func requestFile(_ view:DeskWebView,action:Intent) {
        guard contextUntil>now,validated(view),inChat else{return}
        intent=action
        contextUntil=now+20
        view.evaluateJavaScript("window.wxdeskClipboard?.prepareMenu();void 0")
        if action == .reveal {return feedback(view,"请点微信菜单里的「复制」，工作台将定位已挂载的附件。")}
        feedback(view,action == .preview ? "请点微信菜单里的「复制」，即可在 Mac 预览。" : "请点微信菜单里的「复制」，然后选择 Mac 保存位置。")
    }
    func primaryClick(_ view:DeskWebView){
        guard contextUntil>now else{return cancel()}
        let action=intent
        arm()
        intent=action
        if action != .copy {watchForTimeout(view,after:4.2)}
    }
    private func watchForTimeout(_ view:DeskWebView,after delay:TimeInterval){
        let ticket=generation
        DispatchQueue.main.asyncAfter(deadline:.now()+delay){ [weak self,weak view] in
            guard let self,let view,self.generation==ticket,self.until<=self.now,self.validated(view) else{return}
            self.cancel()
            self.feedback(view,"没有收到附件。请先在微信里下载文件，再右键选择「复制」。")
        }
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
        let ticket=generation
        let operation=readOnly ? "read" : "copy"
        view.evaluateJavaScript("window.wxdeskClipboard?.\(operation)()"){ [weak self] result,_ in
            if result as? Bool != true && self?.generation==ticket {self?.cancel()}
        }
    }
    func pasteIntoChat(_ view:DeskWebView)->Bool {
        guard validated(view),inChat else{return false}
        cancel()
        // No automatic reads on app activation, reconnects, or server messages.
        guard board.availableType(from:[.fileURL])==nil,let value=board.string(forType:.string), !value.isEmpty,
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
        if info["openClick"] as? Bool == true {
            if validated(view),inChat {view.drive.click()}
            return
        }
        if info["locked"] as? Bool == true {
            view.drive.stop()
            view.localPreview.close()
            cancel()
            return
        }
        if let focused=info["focus"] as? Bool {
            inChat=focused
            if focused {view.drive.connect()}
            if !focused {cancel()}
            return
        }
        guard until>now,validated(view),board.changeCount==revision else{return}
        if info["receiving"] as? Bool == true && !receiving {
            receiving=true
            until=now+20
            watchForTimeout(view,after:20.2)
            return
        }
        let action=intent
        cancel()
        if info["cancel"] as? Bool == true {
            if action != .copy {feedback(view,"无法取回完整的附件或图片，请在微信中另存后重试。")}
            return
        }
        let ticket=generation
        if let mime=info["mime"] as? String,let encoded=info["data"] as? String {
            guard !decoding,encoded.utf8.count<=16*1024*1024 else{return}
            decoding=true
            Task {
                defer {decoding=false}
                let image=await Task.detached(priority:.userInitiated){ () -> Data? in
                    guard let bytes=Data(base64Encoded:encoded) else{return nil}
                    return ClipboardImage.png(mime:mime,data:bytes)
                }.value
                guard ticket==generation,validated(view),board.changeCount==revision else{return}
                guard let image else{return feedback(view,"图片不完整、格式不支持或过大，请另存后复制。")}
                if action == .reveal {return feedback(view,"收到的是图片像素，没有可定位的文件。请选「在 Mac 预览」或「下载到本机」。")}
                if action == .save {saveAs(view,image:image);return}
                if action == .preview {view.previewOnMac(image:image);return}
                board.prepareForNewContents(with:.currentHostOnly)
                let ok=board.setData(image,forType:.png)
                feedback(view,ok ? "图片已复制到 Mac" : "图片未能写入 Mac 剪贴板。")
            }
            return
        }
        guard let text=info["text"] as? String,!text.isEmpty,text.utf16.count<=262144,
              !text.utf8.contains(0) else{return}
        if text.hasPrefix("file:///") || text.hasPrefix("copy\nfile:///") || text.hasPrefix("copy\r\nfile:///") {
            receiveFiles(text,view,server,ticket,action)
            return
        }
        if action != .copy {return feedback(view,"没有收到文件或图片，请先在微信中下载原附件。")}
        board.prepareForNewContents(with:.currentHostOnly)
        board.setString(text,forType:.string)
    }

    func feedback(_ view:DeskWebView,_ text:String){
        view.callAsyncJavaScript("window.wxdeskClipboard?.notice(message)",arguments:["message":text],
                                 in:nil,in:.page,completionHandler:nil)
    }
    private func saveAs(_ view:DeskWebView,file:DeskAttachment?=nil,image:Data?=nil){
        guard let window=view.window,validated(view) else{return}
        #if WXDESK_SMOKE
        guard let root=view.deskApp?.probe.root else{return}
        let path=root.appendingPathComponent(file == nil ? "saved.png" : "saved-attachment.txt")
        Task {
            if let file {try? await view.saveToMac(file,to:path)}
            if let image {try? image.write(to:path,options:.withoutOverwriting)}
        }
        #else
        let panel=NSSavePanel()
        panel.title="下载到本机"
        panel.nameFieldStringValue=file?.name ?? "微信图片.png"
        panel.canCreateDirectories=true
        if image != nil {panel.allowedContentTypes=[.png]}
        panel.beginSheetModal(for:window){[weak self,weak view] result in
            guard result == .OK,let path=panel.url,path.isFileURL,let self,let view else{return}
            Task { @MainActor in
                // AppKit can finish the callback before the parent is key again.
                for _ in 0..<20 where view.isCurrent && !self.validated(view) {
                    try? await Task.sleep(nanoseconds:50_000_000)
                }
                guard self.validated(view) else{return}
                do{
                    if let file {
                        self.feedback(view,"正在下载，请保持工作台在前台…")
                        try await view.saveToMac(file,to:path)
                    }else if let image{
                        try image.write(to:path,options:.withoutOverwriting)
                    }else{return}
                    self.feedback(view,"已保存到 Mac。")
                    NSWorkspace.shared.activateFileViewerSelecting([path])
                }catch{
                    self.feedback(view,(error as? Notice)?.errorDescription ?? "未能保存。请换一个未使用的文件名，并重新复制附件。")
                }
            }
        }
        #endif
    }

    // Never open a remote URI locally. Exchange files use the existing
    // account-scoped download route. Chat files require a live clipboard match.
    static func exchangeFile(_ raw:String,_ server:Endpoint)->DeskAttachment? {
        guard raw.hasPrefix("file:///exchange/"),!raw.contains("?"),!raw.contains("#") else{return nil}
        let parts=raw.dropFirst("file:///exchange/".count).split(separator:"/",omittingEmptySubsequences:false)
        guard parts.count==2,let folder=parts[0].removingPercentEncoding,
              let box=["收件":"inbox","待发送":"outbox"][folder],let name=parts[1].removingPercentEncoding,
              var url=URLComponents(url:server.base.appendingPathComponent("api/files/download"),
                                    resolvingAgainstBaseURL:false) else{return nil}
        url.queryItems=[URLQueryItem(name:"box",value:box),URLQueryItem(name:"name",value:name)]
        url.percentEncodedQuery=url.percentEncodedQuery?.replacingOccurrences(of:"+",with:"%2B")
        guard let link=url.string else{return nil}
        return DeskAttachment(link,server:server)
    }

    private func receiveFiles(_ text:String,_ view:DeskWebView,_ server:Endpoint,_ ticket:UInt64,_ action:Intent){
        let lines=text.split(whereSeparator:\.isNewline).map(String.init)
        let items=lines.first=="copy" ? lines.dropFirst() : lines[...]
        let files=items.prefix(32).compactMap{Self.exchangeFile($0,server) ?? DeskAttachment(clipboardURI:$0,server:server)}
        guard !files.isEmpty,files.count==items.count else{
            return feedback(view,"请在微信里另存到 /exchange/收件，再到「收发文件」单击「拖出」复制。")
        }
        if action != .copy && files.count != 1 {return feedback(view,"请一次选择一个文件。")}
        if action == .save {return saveAs(view,file:files[0])}
        Task {
            guard ticket==generation,validated(view),board.changeCount==revision else{return}
            if files.count==1,files[0].fingerprint != nil,view.mounted.configured,let uri=items.first {
                feedback(view,"正在核对已挂载的附件…")
                let resolved=await view.mounted.verifiedURL(uri,file:files[0],view:view)
                guard ticket==generation,validated(view),board.changeCount==revision else{return}
                if let file=resolved {
                    if action == .reveal {
                        NSWorkspace.shared.activateFileViewerSelecting([file])
                        return
                    }
                    if action == .preview,let window=view.window {
                        do {try view.localPreview.show(file,from:window,cleanup:{})}
                        catch {feedback(view,"此类型无法预览，请选择「在 Finder 显示」或「下载到本机」。")}
                        return
                    }
                    if action == .copy {
                        board.prepareForNewContents(with:.currentHostOnly)
                        let ok=board.writeObjects([file as NSURL])
                        return feedback(view,ok ? "已复制挂载目录中的文件。请保持挂载，在 Finder 按 ⌘V。" : "无法写入 Mac 剪贴板。")
                    }
                }
            }
            if action == .reveal {
                feedback(view,"未找到匹配的挂载文件。可通过工作台另存，或取消。")
                return saveAs(view,file:files[0])
            }
            if action == .preview {return view.previewOnMac(file:files[0])}
            feedback(view,"正在将附件复制到 Mac，请保持窗口在前台…")
            let ok=await view.copyToMac(files)
            guard ticket==generation,view.isCurrent else{return}
            feedback(view,ok ? "文件已复制到 Mac，可在 Finder 中粘贴。" : "未取到文件。请另存到 /exchange/收件，再从「收发文件」取回。")
        }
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
        if(!next){stop();right=until=0}
        if(next!==focused){focused=next;relay.postMessage({focus:next})}
      }
      let stop=()=>{},noteTimer;
      function notice(message){
        const toast=document.getElementById('drop-toast');
        if(!toast)return;
        toast.textContent=message;toast.hidden=false;toast.classList.remove('error');
        clearTimeout(noteTimer);
        noteTimer=setTimeout(()=>{if(toast.textContent===message)toast.hidden=true},5200);
      }
      // Subscribe only for a local gesture. Selkies exposes the same event
      // interface for a WebSocket and for its worker transport. Leave the
      // controller's normal handler and seamless clipboard policy untouched.
      function want(manual=false){
        stop();
        until=performance.now()+4000;right=0;
        const w=child(),socket=w?.selkiesTransport,doc=w?.document;
        if(!socket?.addEventListener || !socket?.removeEventListener)return;
        let closed=false,queue=Promise.resolve(),transfer,timer,queued=0;
        const activeRequest=()=>!closed && performance.now()<=until && child()===w &&
            w.document===doc && w.selkiesTransport===socket && active();
        function end(){
          if(closed)return;
          closed=true;clearTimeout(timer);transfer=null;
          socket.removeEventListener('message',receive);
          socket.removeEventListener('close',end);
          until=0;
        }
        stop=end;
        timer=setTimeout(end,4100);
        function reject(){
          if(!closed){end();relay.postMessage({cancel:true})}
        }
        const types=new Set(['image/png','image/jpeg','image/webp','image/bmp','image/x-bmp','image/x-ms-bmp']);
        const maximum=12*1024*1024;
        function publish(mime,data,size){
          if(!types.has(mime)||!data||data.length>maximum*4/3||data.length%4||
             (size!=null && data.length*3/4-(data.endsWith('==')?2:data.endsWith('=')?1:0)!==size))return reject();
          end();relay.postMessage({mime,data});
        }
        function handle(msg){
          if(!activeRequest())return end();
          if(msg==='clipboard_secret' || (msg==='clipboard_reply,cr' && !manual))return reject();
          if(msg.startsWith('clipboard_binary,')){
            const i=msg.indexOf(',',17);
            if(i<0||transfer)return reject();
            return publish(msg.slice(17,i),msg.slice(i+1));
          }
          if(msg.startsWith('clipboard_start,')){
            const [,mime,bytes]=msg.split(',');
            if(!types.has(mime))return;
            const size=Number(bytes);
            if(transfer||!Number.isSafeInteger(size)||size<1||size>maximum)return reject();
            transfer={mime,size,parts:[],length:0};
            until=performance.now()+20000;
            clearTimeout(timer);timer=setTimeout(end,20100);
            relay.postMessage({receiving:true});
          } else if(transfer && msg.startsWith('clipboard_data,')){
            const part=msg.slice(15);
            if(!part || transfer.parts.length>=1024 ||
               (transfer.length+=part.length)>Math.ceil(transfer.size/3)*4)return reject();
            transfer.parts.push(part);
          } else if(transfer && msg==='clipboard_finish'){
            publish(transfer.mime,transfer.parts.join(''),transfer.size);
          }
        }
        async function inflate(buf){
          const reader=new Blob([buf.slice(1)]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
          let total=0,parts=[];
          try{
            while(true){
              const {done,value}=await reader.read();
              if(done)break;
              if((total+=value.length)>1024*1024 || closed)throw Error();
              parts.push(value);
            }
            return await new Blob(parts).text();
          }finally{reader.cancel().catch(()=>{})}
        }
        function receive(e){
          if(closed)return;
          const data=e.data;
          if(typeof data==='string'){
            if(!data.startsWith('clipboard_'))return;
            if(data.length>16*1024*1024+80)return reject();
          }else if(!(data instanceof w.ArrayBuffer) || !data.byteLength ||
                   new Uint8Array(data,0,1)[0]!==5)return;
          else if(data.byteLength>1024*1024)return reject();
          if((queued+=typeof data==='string'?data.length:data.byteLength)>20*1024*1024)return reject();
          queue=queue.then(async()=>{
            if(!activeRequest())return end();
            handle(typeof data==='string'?data:await inflate(data));
          }).catch(reject);
        }
        socket.addEventListener('message',receive);
        socket.addEventListener('close',end);
      }
      function attach(){
        if(root.hidden)relay.postMessage({locked:true});
        const w=child(),doc=w?.document;
        if(doc===current){report();return}
        stop();current=doc;right=until=0;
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
        doc.addEventListener('pointerup',e=>{
          if(e.isTrusted && e.button===0 && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
              valid() && active()) relay.postMessage({openClick:true});
        },true);
        doc.addEventListener('keydown',e=>{
          if(e.isTrusted && valid() && e.ctrlKey && e.code==='KeyC')want();
        },true);
        w.addEventListener('message',event=>{
          if(event.source!==w || event.origin!==origin || event.data?.type!=='clipboardContentUpdate' ||
             performance.now()>until || !valid() || !active())return;
          const {text,secret,truncated,totalLength}=event.data;
          stop();until=0;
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
        notice,
        prepareMenu(){stop();right=performance.now()+20000;until=0},
        copy(){
          const channel=input();if(!channel)return false;
          want();chord(channel,99);
          channel.send('REQUEST_CLIPBOARD');
          return true;
        },
        read(){
          const channel=input();if(!channel)return false;
          want(true);channel.send('cr');return true;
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
      window.addEventListener('blur',()=>{stop();until=right=0});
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
