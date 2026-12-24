// Draws Bunker's app icon at every size macOS wants, into the folder given as the first argument.
// Run by mac/build.sh; `iconutil` then packs the folder into Bunker.icns.

import AppKit

let folder = URL(fileURLWithPath: CommandLine.arguments.dropFirst().first ?? "Bunker.iconset")
try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

/// The mark is drawn on a 64-unit grid, the same one as the web app's icon, inside a dark rounded square.
func icon(pixels: Int) -> Data? {
    guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
                                        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
          let context = NSGraphicsContext(bitmapImageRep: bitmap) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    let size = CGFloat(pixels)
    // Apple's grid: the square takes 824 of 1024 points, with room around it for the shadow.
    let inset = size * 100 / 1024
    let square = NSRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
    let shape = NSBezierPath(roundedRect: square, xRadius: square.width * 0.225, yRadius: square.width * 0.225)
    NSGradient(starting: NSColor(calibratedRed: 0.16, green: 0.16, blue: 0.18, alpha: 1),
               ending: NSColor(calibratedRed: 0.04, green: 0.04, blue: 0.05, alpha: 1))?.draw(in: shape, angle: -90)

    let unit = square.width / 64
    let point = { (x: CGFloat, y: CGFloat) in NSPoint(x: square.minX + x * unit, y: square.minY + (64 - y) * unit) }
    NSColor(calibratedRed: 0.96, green: 0.96, blue: 0.955, alpha: 1).set()
    let dome = NSBezierPath()
    dome.move(to: point(17, 43))
    dome.line(to: point(17, 31))
    dome.appendArc(withCenter: point(32, 31), radius: 15 * unit, startAngle: 180, endAngle: 0, clockwise: true)
    dome.line(to: point(47, 43))
    dome.lineWidth = 4.2 * unit
    dome.lineCapStyle = .round
    dome.stroke()
    let ground = NSBezierPath()
    ground.move(to: point(13, 45))
    ground.line(to: point(51, 45))
    ground.lineWidth = 4.2 * unit
    ground.lineCapStyle = .round
    ground.stroke()
    let door = NSRect(x: square.minX + 27.8 * unit, y: square.minY + (64 - 45) * unit, width: 8.4 * unit, height: 10.5 * unit)
    NSBezierPath(roundedRect: door, xRadius: 1.7 * unit, yRadius: 1.7 * unit).fill()
    NSGraphicsContext.restoreGraphicsState()
    return bitmap.representation(using: .png, properties: [:])
}

for (points, scale) in [(16, 1), (16, 2), (32, 1), (32, 2), (128, 1), (128, 2), (256, 1), (256, 2), (512, 1), (512, 2)] {
    let name = "icon_\(points)x\(points)\(scale == 2 ? "@2x" : "").png"
    guard let data = icon(pixels: points * scale) else { fatalError("could not draw \(name)") }
    try data.write(to: folder.appendingPathComponent(name))
}
