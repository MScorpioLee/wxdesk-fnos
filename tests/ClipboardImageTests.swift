import AppKit
import Foundation

// Synthetic 24-bit DIB matching the Linux clipboard's BITMAPINFOHEADER.
// Vary row padding and order. The top row starts red and the bottom blue.
@main struct ClipboardImageTests {
    static func bitmap(width:Int,height:Int,depth:Int=24) -> Data {
        let stride=((width*depth+31)/32)*4
        let count=stride*abs(height)
        var bytes=Data(count:54+count)
        func set(_ offset:Int,_ value:Int,_ length:Int=4){
            for i in 0..<length {bytes[offset+i]=UInt8(truncatingIfNeeded:value>>(i*8))}
        }
        set(0,0x4d42,2);set(2,bytes.count);set(10,54);set(14,40)
        set(18,width);set(22,height);set(26,1,2);set(28,depth,2);set(34,count)
        bytes[54+(height>0 ? abs(height)-1 : 0)*stride+2]=255
        bytes[54+(height>0 ? 0 : abs(height)-1)*stride]=255
        return bytes
    }
    static func main(){
        var failures=0
        func expect(_ success:Bool,_ label:String){if !success {print("FAIL",label);failures+=1}}
        let sample=bitmap(width:796,height:1052)
        expect(sample.count==2512230,"test header size")
        for (mime,input) in [("image/png",sample), ("image/jpeg",bitmap(width:3,height:2)),
                             ("image/webp",bitmap(width:1,height:2)), ("image/bmp",bitmap(width:3,height:-2)),
                             ("image/x-bmp",bitmap(width:2,height:2,depth:32))] {
            guard let png=ClipboardImage.png(mime:mime,data:input),
                  let rep=NSBitmapImageRep(data:png),
                  let red=rep.colorAt(x:0,y:0)?.usingColorSpace(.sRGB),
                  let blue=rep.colorAt(x:0,y:rep.pixelsHigh-1)?.usingColorSpace(.sRGB)
            else{expect(false,"valid BMP reported as "+mime);continue}
            expect(red.redComponent>0.9 && red.blueComponent<0.1 && blue.blueComponent>0.9,"colors and row order")
            if mime=="image/png" {expect(rep.pixelsWide==796 && rep.pixelsHigh==1052,"full pixel dimensions")}
        }
        expect(ClipboardImage.png(mime:"text/plain",data:sample)==nil,"text not an image")
        expect(ClipboardImage.png(mime:"image/png",data:sample.dropLast())==nil,"truncated BMP")
        for (offset,value) in [(2,0),(6,42),(10,52),(14,18),(18,0),(26,0),(28,8),(30,1),(34,1),(46,1)]{
            var damaged=bitmap(width:3,height:2)
            damaged[offset]=UInt8(value)
            expect(ClipboardImage.png(mime:"image/png",data:damaged)==nil,"invalid BMP field "+String(offset))
        }
        guard failures==0 else{exit(1)}
        print("OK BMP fallback, 796x1052, padding, orientation, opaque BGRX, invalid headers and lengths")
    }
}
