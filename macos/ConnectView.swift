import AppKit

extension NSColor {
    static func ink(_ hex: Int) -> NSColor {
        .init(srgbRed: CGFloat(hex >> 16 & 255)/255, green: CGFloat(hex >> 8 & 255)/255,
              blue: CGFloat(hex & 255)/255, alpha: 1)
    }
}
private let teal = NSColor.ink(0x05765e)

private final class Illustration: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        NSGradient(starting: .ink(0xedfaf5), ending: .ink(0xc3eddf))!.draw(in: bounds, angle: 90)
        // A single small desktop, file and storage array drawn at the display scale.
        let c = bounds.width / 2
        func rect(_ x: CGFloat,_ y: CGFloat,_ w: CGFloat,_ h: CGFloat,_ r: CGFloat,_ fill: Int) {
            let p = NSBezierPath(roundedRect: NSRect(x: c+x,y:y,width:w,height:h), xRadius:r,yRadius:r)
            NSColor.ink(fill).setFill(); p.fill()
        }
        func dot(_ x: CGFloat,_ y: CGFloat,_ radius: CGFloat,_ color: Int) {
            NSColor.ink(color).setFill()
            NSBezierPath(ovalIn: NSRect(x:c+x-radius,y:y-radius,width:radius*2,height:radius*2)).fill()
        }
        for i in 0...10 { for j in 0...8 {
            dot(CGFloat(i*25-125),CGFloat(j*24+95),1,0xbbe1d5)
        }}
        let cable = NSBezierPath()
        cable.move(to: NSPoint(x:c-110,y:202))
        cable.line(to: NSPoint(x:c-110,y:297))
        cable.curve(to: NSPoint(x:c-86,y:321),controlPoint1:NSPoint(x:c-110,y:315),controlPoint2:NSPoint(x:c-103,y:321))
        cable.line(to: NSPoint(x:c+88,y:321))
        cable.curve(to:NSPoint(x:c+112,y:297),controlPoint1:NSPoint(x:c+105,y:321),controlPoint2:NSPoint(x:c+112,y:314))
        cable.line(to:NSPoint(x:c+112,y:204))
        NSColor.ink(0x76bda7).setStroke(); cable.lineWidth=1.6; cable.stroke()
        dot(-110,202,4,0x489f88);dot(112,204,4,0x489f88)
        rect(-25,174,50,57,7,0x9cd8c5)
        rect(-44,223,88,7,3,0x72bda7)
        rect(-90,94,180,120,14,0x155c50)
        rect(-85,99,170,108,10,0xfafefd)
        rect(-82,102,164,102,9,0xe8f8f2)
        rect(-60,122,83,33,12,0x08785e)
        for x in [-36,-19,-2] {dot(CGFloat(x),139,3,0xeafff7)}
        rect(4,163,55,25,10,0x8ce4c2)
        rect(16,174,30,3,1.5,0x268168)
        for y:CGFloat in [285,244] {
            rect(-80,y+9,160,46,12,0x94cbbd)
            rect(-80,y+5,160,46,12,0x508c80)
            rect(-80,y,160,45,12,0xffffff)
            rect(-62,y+19,59,7,3.5,0xc9e6dc)
            dot(43,y+22,4,0xc2dfd6); dot(58,y+22,4,0x10ba83)
        }
        for (x,y) in [(-104,121),(100,256),(80,74)] {
            rect(CGFloat(x-5),CGFloat(y-1),10,2,1,0x50a28a)
            rect(CGFloat(x-1),CGFloat(y-5),2,10,1,0x50a28a)
        }
    }
}

private final class ConnectButton: NSButton {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect:NSRect) {
        let p=NSBezierPath(roundedRect:bounds,xRadius:10,yRadius:10)
        (isEnabled ? (isHighlighted ? NSColor.ink(0x03533f) : teal) : .ink(0x8db7ab)).setFill()
        p.fill()
        let attributes: [NSAttributedString.Key:Any]=[.font:NSFont.systemFont(ofSize:15,weight:.semibold),.foregroundColor:NSColor.white]
        let size=(title as NSString).size(withAttributes:attributes)
        (title as NSString).draw(at:NSPoint(x:(bounds.width-size.width)/2,y:(bounds.height-size.height)/2),withAttributes:attributes)
    }
}

@MainActor final class ConnectView: NSView, NSTextFieldDelegate {
    let address = NSTextField()
    let code = NSSecureTextField()
    let method = NSSegmentedControl(labels:["配对码","工作台密码"],trackingMode:.selectOne,target:nil,action:nil)
    var usesPassword: Bool { method.selectedSegment == 1 }
    private var grantID:String?
    var usesDevice:Bool {grantID != nil && !usesPassword && code.stringValue.isEmpty}
    var edited:(()->Void)?
    private let note = NSTextField(wrappingLabelWithString:"")
    private let button = ConnectButton()
    static let size=NSSize(width:790,height:510)
    override var isFlipped: Bool { true }
    let action: ()->Void
    init(action:@escaping ()->Void) {
        self.action=action
        super.init(frame:NSRect(origin:.zero,size:Self.size))
        appearance=NSAppearance(named:.aqua)
        wantsLayer=true
        layer?.backgroundColor=NSColor.white.cgColor
        let art=Illustration(frame:NSRect(x:0,y:0,width:312,height:510))
        addSubview(art)
        func label(_ string:String,x:CGFloat,y:CGFloat,width:CGFloat,height:CGFloat,size:CGFloat,weight:NSFont.Weight = .regular,color:Int = 0x203c35,center:Bool=false) {
            let text=NSTextField(wrappingLabelWithString:string)
            text.frame=NSRect(x:x,y:y,width:width,height:height)
            text.font = .systemFont(ofSize:size,weight:weight)
            text.textColor = .ink(color)
            if center { text.alignment = .center }
            addSubview(text)
        }
        label("微信工作台",x:16,y:373,width:280,height:39,size:25,weight:.bold,color:0x0b5948,center:true)
        label("聊天记录和附件留在飞牛上",x:12,y:415,width:288,height:26,size:14,color:0x396b60,center:true)
        let x:CGFloat=360,w:CGFloat=382
        label("连接飞牛",x:x,y:47,width:w,height:42,size:28,weight:.bold)
        label("在飞牛「微信工作台」点「连接设备」获取配对码。输入内网 IP 后，也可用工作台密码登录微信 1。",x:x,y:99,width:w,height:50,size:14,color:0x586f6b)
        func input(_ field:NSTextField, labelText:String, hint:String, y:CGFloat) {
            label(labelText,x:x,y:y,width:w,height:23,size:14,weight:.medium)
            let box=NSView(frame:NSRect(x:x,y:y+28,width:w,height:43))
            box.wantsLayer=true
            box.layer?.backgroundColor=NSColor.ink(0xf7faf9).cgColor
            box.layer?.borderColor=NSColor.ink(0xccdbd6).cgColor
            box.layer?.borderWidth=1
            box.layer?.cornerRadius=9
            field.isBezeled=false;field.drawsBackground=false
            field.placeholderString=hint;field.setAccessibilityLabel(labelText)
            field.font = .systemFont(ofSize:15)
            field.textColor = .ink(0x132e26)
            field.cell?.usesSingleLineMode=true;field.cell?.isScrollable=true
            field.frame=NSRect(x:12,y:9,width:w-24,height:24)
            field.lineBreakMode = .byClipping
            box.addSubview(field);addSubview(box)
        }
        input(address,labelText:"工作台地址",hint:"内网 IP 和端口，或 HTTPS 地址",y:157)
        input(code,labelText:"登录方式",hint:"16 位一次性配对码，区分大小写",y:250)
        method.frame=NSRect(x:x+w-220,y:242,width:220,height:30)
        method.setAccessibilityLabel("登录方式")
        method.segmentStyle = .rounded
        method.selectedSegmentBezelColor=teal
        method.selectedSegment=0
        method.target=self;method.action=#selector(changeMethod)
        addSubview(method)
        address.delegate=self
        code.delegate=self
        address.nextKeyView=code
        address.target=self;address.action=#selector(nextField)
        code.target=self;code.action=#selector(go)
        note.frame=NSRect(x:x,y:332,width:w,height:46)
        note.font = .systemFont(ofSize:12.5)
        note.setAccessibilityLabel("连接提示")
        addSubview(note)
        button.title="连接工作台";button.isBordered=false;button.setButtonType(.momentaryChange)
        button.frame=NSRect(x:x,y:385,width:w,height:44)
        button.target=self;button.action=#selector(go);button.keyEquivalent="\r"
        addSubview(button)
        label("HTTPS 长期码会保存本机授权，并替换同一地址的旧授权。请在飞牛撤销旧授权。普通配对码不会保存授权。",x:x,y:444,width:w,height:54,size:12.5,color:0x607572,center:true)
        reset()
    }
    required init?(coder:NSCoder){fatalError()}
    // Credentials never carry across a change of address or login method.
    func controlTextDidChange(_ notification:Notification){
        edited?()
        if notification.object as? NSTextField === address {reset()}
        else if notification.object as? NSTextField === code {message(nil)}
    }
    func reset(_ error:String?=nil){
        method.selectedSegment=0
        grantID=nil
        if let server=try? Endpoint(address.stringValue), !server.isLANHTTP,
           let grant=try? DeviceStore.local.load(server) {grantID=grant.id}
        updateField()
        message(error)
    }
    private func updateField(){
        code.stringValue=""
        code.placeholderString=usesPassword ? "输入工作台密码，仅本次使用" :
            grantID != nil ? "留空使用本机授权，或输入新的配对码" : "16 位一次性配对码，区分大小写"
        code.setAccessibilityLabel(usesPassword ? "工作台密码" : "一次性配对码")
    }
    @objc private func changeMethod(){
        updateField()
        message(nil)
        window?.makeFirstResponder(code)
    }
    @objc private func nextField(){window?.makeFirstResponder(code)}
    @objc private func go(){if button.isEnabled {action()}}
    func message(_ text:String?,pending:Bool=false){
        let hint:String
        if usesDevice, let grantID {
            hint="此 Mac 的授权尾号为 \(grantID.suffix(6))。可在飞牛「连接设备」中撤销。"
        } else if usesPassword {
            hint="HTTP 不加密密码。请核对 NAS 地址，仅在可信局域网或已连接的 OpenVPN 隧道内使用。"
        } else if (try? Endpoint(address.stringValue))?.isLANHTTP == true {
            hint="内网 HTTP 未加密，请仅在可信网络使用。配对码两分钟内有效。"
        } else {
            hint="配对码两分钟内有效。外网连接请使用 HTTPS。"
        }
        note.stringValue=text ?? hint
        note.textColor = text != nil && !pending ? .ink(0xb33822) : .ink(0x607572)
        button.title=pending ? "正在连接…" : usesDevice ? "使用本机授权连接" : "连接工作台"
        button.isEnabled = !pending
        button.needsDisplay=true
        address.isEditable = !pending;code.isEditable = !pending
        method.isEnabled = !pending
        method.setEnabled((try? Endpoint(address.stringValue))?.isLANHTTP == true,forSegment:1)
    }
}
