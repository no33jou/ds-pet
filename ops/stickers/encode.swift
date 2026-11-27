// Frames → H.264 MP4, the file Sunny plays as an animated sticker (the Sunny iOS client writes the same:
// AVAssetWriter, .mp4, h264). The loop is written `repeats` times so a client that plays it once
// still shows a few beats.
//
// usage: swift -suppress-warnings ops/stickers/encode.swift <frames dir> <out.mp4> [fps=24] [repeats=3]
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO

let arguments = CommandLine.arguments
guard arguments.count >= 3 else { fatalError("usage: encode.swift <frames dir> <out.mp4> [fps] [repeats]") }
let framesURL = URL(fileURLWithPath: arguments[1])
let outURL = URL(fileURLWithPath: arguments[2])
let fps = arguments.count > 3 ? Int32(arguments[3])! : 24
let repeats = arguments.count > 4 ? Int(arguments[4])! : 3

let files = try FileManager.default.contentsOfDirectory(at: framesURL, includingPropertiesForKeys: nil)
    .filter { $0.pathExtension == "png" }
    .sorted { $0.lastPathComponent < $1.lastPathComponent }
let images = files.compactMap { url -> CGImage? in
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}
guard let first = images.first, images.count == files.count else { fatalError("no readable frames in \(framesURL.path)") }
let (width, height) = (first.width, first.height)

try? FileManager.default.removeItem(at: outURL)
let writer = try AVAssetWriter(url: outURL, fileType: .mp4)
let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width,
    AVVideoHeightKey: height,
    AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 1_000_000],  // Tweaks.animatedStickerBitrate
])
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
])
writer.add(input)
guard writer.startWriting() else { fatalError("\(writer.error!)") }
writer.startSession(atSourceTime: .zero)

func buffer(_ image: CGImage) -> CVPixelBuffer {
    var made: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &made)
    let pixels = made!
    CVPixelBufferLockBaseAddress(pixels, [])
    let context = CGContext(
        data: CVPixelBufferGetBaseAddress(pixels), width: width, height: height, bitsPerComponent: 8,
        bytesPerRow: CVPixelBufferGetBytesPerRow(pixels), space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue)!
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    CVPixelBufferUnlockBaseAddress(pixels, [])
    return pixels
}

var index: Int64 = 0
for _ in 0..<repeats {
    for image in images {
        while !input.isReadyForMoreMediaData { usleep(2_000) }
        adaptor.append(buffer(image), withPresentationTime: CMTime(value: index, timescale: fps))
        index += 1
    }
}
input.markAsFinished()
writer.endSession(atSourceTime: CMTime(value: index, timescale: fps))
let done = DispatchSemaphore(value: 0)
writer.finishWriting { done.signal() }
done.wait()
guard writer.status == .completed else { fatalError("\(String(describing: writer.error))") }
let size = (try FileManager.default.attributesOfItem(atPath: outURL.path)[.size] as? Int) ?? 0
print("\(outURL.lastPathComponent): \(width)x\(height), \(index) frames, \(size / 1024)KB")
