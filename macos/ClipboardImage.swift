import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import zlib

/// Validates an inbound image and returns only freshly encoded pixels.
enum ClipboardImage {
    private static let maxBytes = 12 * 1024 * 1024
    private static let maxSide = 16_384
    private static let maxPixels = 24_000_000

    static func png(mime: String, data: Data) -> Data? {
        guard (12...maxBytes).contains(data.count) else { return nil }
        let type: UTType
        let format=mime.lowercased()
        // WeChat under Wayland may offer PNG, JPEG and WebP while returning
        // the same uncompressed Windows bitmap for every requested image type.
        // Accept only this validated layout, never sniff arbitrary payloads.
        if data.starts(with:[0x42,0x4d]) {
            guard ["image/png","image/jpeg","image/webp","image/bmp","image/x-bmp","image/x-ms-bmp"].contains(format),
                  data.withUnsafeBytes(validBMP) else{return nil}
            type = .bmp
        } else {
            switch format {
            case "image/png":
                guard data.withUnsafeBytes(validPNG) else { return nil }
                type = .png
            case "image/jpeg":
                guard data.withUnsafeBytes(validJPEG) else { return nil }
                type = .jpeg
            case "image/webp":
                guard data.withUnsafeBytes(validWebP) else { return nil }
                type = .webP
            default:
                return nil
            }
        }

        return autoreleasepool {
            let options = [kCGImageSourceShouldCache: false] as CFDictionary
            guard let source = CGImageSourceCreateWithData(data as CFData, options),
                  CGImageSourceGetType(source) as String? == type.identifier,
                  CGImageSourceGetStatus(source) == .statusComplete,
                  CGImageSourceGetCount(source) == 1,
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
                  let w = properties[kCGImagePropertyPixelWidth] as? Int,
                  let h = properties[kCGImagePropertyPixelHeight] as? Int,
                  validSize(w, h)
            else { return nil }

            // Decode the full image. ImageIO's thumbnail path may report a
            // complete frame even when the JPEG scan ended prematurely.
            let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
            let decode = [kCGImageSourceShouldCache: true,
                          kCGImageSourceShouldCacheImmediately: true] as CFDictionary
            guard (1...8).contains(orientation),
                  let image = CGImageSourceCreateImageAtIndex(source, 0, decode),
                  image.width == w, image.height == h,
                  CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
                  let color = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: nil, width: orientation >= 5 ? h : w,
                                          height: orientation >= 5 ? w : h,
                                          bitsPerComponent: 8, bytesPerRow: 0, space: color,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return nil }
            context.concatenate(transform(orientation, width: CGFloat(w), height: CGFloat(h)))
            context.setBlendMode(.copy)
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            guard CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
                  let pixels = context.makeImage() else { return nil }
            return encode(pixels)
        }
    }

    private static func validSize(_ w: Int, _ h: Int) -> Bool {
        (1...maxSide).contains(w) && (1...maxSide).contains(h) && w * h <= maxPixels
    }

    // Bake EXIF orientation into the pixels using Core Graphics' bottom-left origin.
    private static func transform(_ orientation: Int, width w: CGFloat, height h: CGFloat) -> CGAffineTransform {
        switch orientation {
        case 2: return CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: w, ty: 0)
        case 3: return CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: w, ty: h)
        case 4: return CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: h)
        case 5: return CGAffineTransform(a: 0, b: -1, c: -1, d: 0, tx: h, ty: w)
        case 6: return CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: w)
        case 7: return CGAffineTransform(a: 0, b: 1, c: 1, d: 0, tx: 0, ty: 0)
        case 8: return CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: h, ty: 0)
        default: return .identity
        }
    }

    // ImageIO can salvage partial files and present just the first frame of
    // some animations. Check the container before invoking the decoder.
    private static func validBMP(_ bytes: UnsafeRawBufferPointer) -> Bool {
        guard bytes.count >= 54 else { return false }
        func u32(_ i: Int) -> Int {
            Int(bytes.loadUnaligned(fromByteOffset: i, as: UInt32.self).littleEndian)
        }
        let width = u32(18)
        let height = abs(Int(bytes.loadUnaligned(fromByteOffset: 22, as: Int32.self).littleEndian))
        let depth = Int(bytes.loadUnaligned(fromByteOffset: 28, as: UInt16.self).littleEndian)
        guard u32(2) == bytes.count, u32(6) == 0, u32(10) == 54, u32(14) == 40,
              validSize(width, height), bytes[26] == 1, bytes[27] == 0,
              depth == 24 || depth == 32, u32(30) == 0, u32(46) == 0, u32(50) == 0
        else { return false }
        let size = ((width * depth + 31) / 32) * 4 * height
        return bytes.count == 54 + size && (u32(34) == size || u32(34) == 0)
    }

    private static func validJPEG(_ bytes: UnsafeRawBufferPointer) -> Bool {
        guard bytes.starts(with: [0xff, 0xd8]), bytes.suffix(2).elementsEqual([0xff, 0xd9])
        else { return false }
        var offset = 2
        var scanning = false
        while offset < bytes.count {
            if scanning {
                while offset < bytes.count && bytes[offset] != 0xff { offset += 1 }
            }
            guard offset < bytes.count, bytes[offset] == 0xff else { return false }
            while offset < bytes.count && bytes[offset] == 0xff { offset += 1 }
            guard offset < bytes.count else { return false }
            let marker = bytes[offset]
            offset += 1
            switch marker {
            case 0xd9: return scanning && offset == bytes.count
            case 0xd8: return false
            case 0, 0xd0...0xd7:
                guard scanning else { return false } // Escaped FF or restart.
            default:
                // Skip entire segments, including any nested EXIF thumbnail.
                guard offset <= bytes.count - 2 else { return false }
                let size = Int(bytes.loadUnaligned(fromByteOffset: offset, as: UInt16.self).bigEndian)
                guard size >= 2, size <= bytes.count - offset else { return false }
                scanning = marker == 0xda
                offset += size
            }
        }
        return false
    }

    private static func validPNG(_ bytes: UnsafeRawBufferPointer) -> Bool {
        guard bytes.count >= 33, bytes.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]),
              let base = bytes.bindMemory(to: UInt8.self).baseAddress else { return false }
        let w = Int(bytes.loadUnaligned(fromByteOffset: 16, as: UInt32.self).bigEndian)
        let h = Int(bytes.loadUnaligned(fromByteOffset: 20, as: UInt32.self).bigEndian)
        guard validSize(w, h) else { return false }
        var offset = 8
        var compressed = Data()
        while offset <= bytes.count - 12 {
            let size = Int(bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self).bigEndian)
            guard size <= bytes.count - offset - 12 else { return false }
            let end = offset + 8 + size
            let crc = bytes.loadUnaligned(fromByteOffset: end, as: UInt32.self).bigEndian
            guard crc32(0, base + offset + 4, UInt32(size + 4)) == crc else { return false }
            let chunk = String(decoding: bytes[offset + 4..<offset + 8], as: UTF8.self)
            if offset == 8 && chunk != "IHDR" { return false }
            switch chunk {
            case "IHDR": guard offset == 8, size == 13 else { return false }
            case "IDAT": compressed.append(base + offset + 8, count: size)
            case "IEND":
                guard size == 0, end + 4 == bytes.count, !compressed.isEmpty else { return false }
                return completeScanlines(compressed, header: bytes, width: w, height: h)
            case "acTL", "fcTL", "fdAT": return false
            default: break
            }
            offset = end + 4
        }
        return false
    }

    // ImageIO may accept a truncated IDAT stream even if all chunk CRCs pass.
    // Verify zlib termination and the exact row count with a fixed-size scratch buffer.
    private static func completeScanlines(_ data: Data, header: UnsafeRawBufferPointer,
                                          width: Int, height: Int) -> Bool {
        guard let channels = [0: 1, 2: 3, 3: 1, 4: 2, 6: 4][Int(header[25])],
              [1, 2, 4, 8, 16].contains(header[24]), header[28] <= 1 else { return false }
        let bits = channels * Int(header[24])
        let adam7 = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
                     (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
        var expected = 0
        for (x, y, dx, dy) in header[28] == 0 ? [(0, 0, 1, 1)] : adam7 {
            guard x < width, y < height else { continue }
            let columns = (width - x + dx - 1) / dx
            let rows = (height - y + dy - 1) / dy
            expected += rows * (1 + (columns * bits + 7) / 8)
        }
        return data.withUnsafeBytes { raw in
            var stream = z_stream()
            guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK
            else { return false }
            defer { inflateEnd(&stream) }
            stream.next_in = UnsafeMutablePointer(mutating: raw.bindMemory(to: UInt8.self).baseAddress)
            stream.avail_in = UInt32(raw.count)
            return withUnsafeTemporaryAllocation(of: UInt8.self, capacity: 32_768) { scratch in
                while stream.total_out <= expected {
                    stream.next_out = scratch.baseAddress
                    stream.avail_out = UInt32(scratch.count)
                    let status = inflate(&stream, Z_NO_FLUSH)
                    if status == Z_STREAM_END { return stream.total_out == expected && stream.avail_in == 0 }
                    if status != Z_OK { return false }
                }
                return false
            }
        }
    }

    private static func validWebP(_ bytes: UnsafeRawBufferPointer) -> Bool {
        guard bytes.starts(with: "RIFF".utf8), bytes[8..<12].elementsEqual("WEBP".utf8),
              bytes.loadUnaligned(fromByteOffset: 4, as: UInt32.self).littleEndian == bytes.count - 8
        else { return false }
        var offset = 12
        var hasPixels = false
        while offset <= bytes.count - 8 {
            let size = Int(bytes.loadUnaligned(fromByteOffset: offset + 4, as: UInt32.self).littleEndian)
            guard size <= bytes.count - offset - 8 else { return false }
            switch String(decoding: bytes[offset..<offset + 4], as: UTF8.self) {
            case "VP8X":
                guard offset == 12, size == 10, bytes[offset + 8] & 0x02 == 0 else { return false }
            case "ANIM", "ANMF": return false
            case "VP8 ", "VP8L":
                guard !hasPixels, size > 0 else { return false }
                hasPixels = true
            default: break
            }
            offset += 8 + size + size % 2
        }
        return hasPixels && offset == bytes.count
    }

    private final class Buffer {
        var data = Data()
        var overflow = false
    }

    // Enforce the byte limit as the PNG is written, even for noisy JPEGs.
    private static func encode(_ image: CGImage) -> Data? {
        let output = Buffer()
        var callbacks = CGDataConsumerCallbacks(putBytes: { info, bytes, size in
            guard let info else { return 0 }
            let buffer = Unmanaged<Buffer>.fromOpaque(info).takeUnretainedValue()
            guard !buffer.overflow, size <= ClipboardImage.maxBytes - buffer.data.count else {
                buffer.overflow = true
                return 0
            }
            buffer.data.append(bytes.assumingMemoryBound(to: UInt8.self), count: size)
            return size
        }, releaseConsumer: nil)
        return withExtendedLifetime(output) {
            guard let consumer = CGDataConsumer(info: Unmanaged.passUnretained(output).toOpaque(),
                                                cbks: &callbacks),
                  let destination = CGImageDestinationCreateWithDataConsumer(
                    consumer, UTType.png.identifier as CFString, 1, nil)
            else { return nil }
            CGImageDestinationAddImage(destination, image, nil)
            guard CGImageDestinationFinalize(destination), !output.overflow, !output.data.isEmpty
            else { return nil }
            return output.data
        }
    }
}
