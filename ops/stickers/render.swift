// Re-render existing poster art with expression-specific seamless motion.
// usage: swift render.swift <poster directory> <frames directory>
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
guard args.count == 3 else { fatalError("usage: render.swift <posters> <frames>") }
let names = ["冲鸭", "呜呜", "打哈欠", "气鼓鼓", "赶工", "蹦起来", "蹭蹭", "遵命", "鞠躬"]
let side = 360
let count = 72
for name in names {
    let source = URL(fileURLWithPath: args[1]).appendingPathComponent("\(name).png")
    guard let decoder = CGImageSourceCreateWithURL(source as CFURL, nil),
          let art = CGImageSourceCreateImageAtIndex(decoder, 0, nil) else { fatalError("Unreadable: \(source.path)") }
    let folder = URL(fileURLWithPath: args[2]).appendingPathComponent(name)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    for i in 0..<count {
        let t = Double(i) / Double(count)
        let phase = 2 * Double.pi * t
        var x = 0.0, y = 0.0, angle = 0.0, sx = 1.0, sy = 1.0
        let pulse = pow(max(0, sin(phase * 2)), 2)
        switch name {
        case "冲鸭": y = 12 * pulse; sy = 1 + 0.025 * pulse; angle = 0.025 * sin(phase * 2)
        case "蹦起来": y = 23 * pow(sin(phase), 2); angle = 0.065 * sin(phase); sy = 1 + 0.025 * cos(phase * 2)
        case "呜呜": y = 4 * pulse; x = 1.5 * sin(phase * 10) * pulse; angle = 0.025 * sin(phase)
        case "打哈欠": angle = 0.07 * (1 - cos(phase)) / 2; sy = 1 - 0.025 * (1 - cos(phase)) / 2
        case "气鼓鼓": x = 2 * sin(phase * 8); sx = 1 + 0.025 * (1 - cos(phase * 2)) / 2
        case "赶工": y = 2.5 * sin(phase * 8); angle = 0.02 * sin(phase * 2)
        case "蹭蹭": angle = 0.065 * sin(phase * 2); x = 4 * sin(phase * 2)
        case "遵命": sy = 1 - 0.045 * pulse; angle = 0.025 * pulse
        case "鞠躬": sy = 1 - 0.07 * pow(sin(phase / 2), 2); angle = 0.05 * pow(sin(phase / 2), 2)
        default: break
        }
        let ctx = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8,
                            bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.setFillColor(CGColor(gray: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: side, height: side))
        ctx.interpolationQuality = .high
        ctx.translateBy(x: 180 + x, y: 18 + y)
        ctx.rotate(by: angle)
        ctx.scaleBy(x: sx * 0.9, y: sy * 0.9)
        ctx.draw(art, in: CGRect(x: -180, y: 0, width: side, height: side))
        let url = folder.appendingPathComponent(String(format: "%03d.png", i))
        let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
        guard CGImageDestinationFinalize(dest) else { fatalError("Cannot write \(url.path)") }
    }
    print("\(name): \(count) frames")
}
