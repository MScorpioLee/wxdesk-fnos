import AppKit
import Quartz

// Preview a single explicitly requested document. Never launch its associated
// app or follow a remote URL. The caller owns the private folder until show().
@MainActor final class LocalPreview:NSObject, NSWindowDelegate {
    private(set) var panel:NSPanel?
    private(set) var item:URL?
    private var cleanup:(()->Void)?
    static func supports(_ name:String)->Bool {
        let ext=(name as NSString).pathExtension.lowercased()
        return ["pdf","txt","csv","rtf","doc","docx","xls","xlsx","ppt","pptx",
                "pages","numbers","key","png","jpg","jpeg","webp","heic","gif",
                "tif","tiff","bmp","mp4","m4v","mov"].contains(ext)
    }
    func show(_ file:URL,from parent:NSWindow,cleanup:@escaping ()->Void) throws {
        guard file.isFileURL,Self.supports(file.lastPathComponent) else{throw Notice("该文件不支持预览，请选择下载到本机。")}
        close()
        let screen=parent.screen?.visibleFrame ?? parent.frame
        let size=NSSize(width:min(880,screen.width*0.86),height:min(700,screen.height*0.8))
        let frame=NSRect(origin:.zero,size:size)
        let sheet=NSPanel(contentRect:frame,styleMask:[.titled,.closable,.resizable],backing:.buffered,defer:false)
        sheet.isReleasedWhenClosed=false
        sheet.isRestorable=false
        sheet.hidesOnDeactivate=false
        sheet.collectionBehavior=[.fullScreenAuxiliary]
        sheet.title="预览 · "+file.lastPathComponent
        sheet.contentMinSize=NSSize(width:340,height:230)
        guard let preview=QLPreviewView(frame:frame,style:.normal) else{throw Notice("无法启动本机预览，请下载后查看。")}
        preview.autostarts=false
        preview.shouldCloseWithWindow=true
        sheet.contentView=preview
        sheet.delegate=self
        panel=sheet
        item=file
        self.cleanup=cleanup
        sheet.setFrameOrigin(NSPoint(x:parent.frame.midX-sheet.frame.width/2,y:parent.frame.midY-sheet.frame.height/2))
        sheet.setFrame(sheet.constrainFrameRect(sheet.frame,to:parent.screen),display:false)
        preview.previewItem=file as NSURL
        sheet.makeKeyAndOrderFront(nil)
        DispatchQueue.main.asyncAfter(deadline:.now()+1800){[weak self,weak sheet] in
            if let self,let sheet,self.panel===sheet {self.close()}
        }
    }
    func close(){panel?.close()}
    func windowWillClose(_ notification:Notification){
        guard notification.object as? NSPanel === panel else{return}
        item=nil
        panel=nil
        cleanup?()
        cleanup=nil
    }
}
