// macOS menu bar tray and icon helper for Course Pilot.
// Compiled at build time (or on demand in dev) with swiftc -O -framework AppKit.
import AppKit
import Foundation

func writeJSON(_ payload: [String: String]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var text = String(data: data, encoding: .utf8) else { return }
    text.append("\n")
    if let out = text.data(using: .utf8) {
        FileHandle.standardOutput.write(out)
    }
}

func buildBrandPath(scale: CGFloat, offsetX: CGFloat, offsetY: CGFloat) -> NSBezierPath {
    func pt(_ x: CGFloat, _ y: CGFloat) -> NSPoint {
        NSPoint(x: x * scale + offsetX, y: y * scale + offsetY)
    }

    let path = NSBezierPath()
    path.windingRule = .nonZero

    // Path 1 from src/web/static/favicon.svg (viewBox 0 0 140 140)
    path.move(to: pt(86.753906, 25.230469))
    path.curve(to: pt(81.4375, 22.691406), controlPoint1: pt(86.753906, 25.230469), controlPoint2: pt(84.464844, 22.691406))
    path.curve(to: pt(70.316406, 37.027344), controlPoint1: pt(81.4375, 22.691406), controlPoint2: pt(74.816406, 22.691406))
    path.curve(to: pt(66.472656, 68.15625), controlPoint1: pt(70.316406, 37.027344), controlPoint2: pt(66.472656, 49.558594))
    path.curve(to: pt(70.070312, 98.054688), controlPoint1: pt(66.472656, 68.15625), controlPoint2: pt(66.472656, 85.6875))
    path.curve(to: pt(78.902344, 110.589844), controlPoint1: pt(70.070312, 98.054688), controlPoint2: pt(73.667969, 110.589844))
    path.curve(to: pt(85.691406, 103.707031), controlPoint1: pt(78.902344, 110.589844), controlPoint2: pt(82.582031, 110.589844))
    path.curve(to: pt(90.105469, 85.605469), controlPoint1: pt(85.691406, 103.707031), controlPoint2: pt(88.796875, 96.828125))
    path.line(to: pt(99.921875, 83.144531))
    path.curve(to: pt(89.535156, 117.550781), controlPoint1: pt(99.921875, 83.144531), controlPoint2: pt(97.386719, 104.035156))
    path.curve(to: pt(71.214844, 131.152344), controlPoint1: pt(89.535156, 117.550781), controlPoint2: pt(81.4375, 131.152344))
    path.curve(to: pt(50.28125, 112.71875), controlPoint1: pt(71.214844, 131.152344), controlPoint2: pt(58.949219, 131.152344))
    path.curve(to: pt(41.613281, 68.15625), controlPoint1: pt(50.28125, 112.71875), controlPoint2: pt(41.613281, 94.289062))
    path.curve(to: pt(50.28125, 23.429688), controlPoint1: pt(41.613281, 68.15625), controlPoint2: pt(41.613281, 42.023438))
    path.curve(to: pt(71.214844, 4.914062), controlPoint1: pt(50.28125, 23.429688), controlPoint2: pt(58.949219, 4.914062))
    path.curve(to: pt(92.234375, 23.753906), controlPoint1: pt(71.214844, 4.914062), controlPoint2: pt(83.484375, 4.914062))
    path.line(to: pt(86.753906, 25.230469))
    path.close()

    // Path 2 from src/web/static/favicon.svg
    path.move(to: pt(121.265625, 50.378906))
    path.curve(to: pt(77.351562, 71.1875), controlPoint1: pt(121.265625, 50.378906), controlPoint2: pt(104.335938, 64.386719))
    path.curve(to: pt(28.773438, 73.480469), controlPoint1: pt(77.351562, 71.1875), controlPoint2: pt(50.28125, 77.902344))
    path.curve(to: pt(4.078125, 55.703125), controlPoint1: pt(28.773438, 73.480469), controlPoint2: pt(7.265625, 68.894531))
    path.curve(to: pt(13.234375, 32.601562), controlPoint1: pt(4.078125, 55.703125), controlPoint2: pt(1.378906, 44.726562))
    path.curve(to: pt(45.945312, 12.53125), controlPoint1: pt(13.234375, 32.601562), controlPoint2: pt(24.929688, 20.5625))
    path.line(to: pt(47.335938, 17.9375))
    path.curve(to: pt(28.28125, 29.816406), controlPoint1: pt(47.335938, 17.9375), controlPoint2: pt(35.070312, 23.183594))
    path.curve(to: pt(22.886719, 42.761719), controlPoint1: pt(28.28125, 29.816406), controlPoint2: pt(21.332031, 36.78125))
    path.curve(to: pt(39.324219, 52.671875), controlPoint1: pt(22.886719, 42.761719), controlPoint2: pt(24.929688, 50.378906))
    path.curve(to: pt(72.199219, 50.296875), controlPoint1: pt(39.324219, 52.671875), controlPoint2: pt(53.632812, 54.882812))
    path.curve(to: pt(102.375, 36.945312), controlPoint1: pt(72.199219, 50.296875), controlPoint2: pt(90.597656, 45.710938))
    path.curve(to: pt(112.023438, 20.398438), controlPoint1: pt(102.375, 36.945312), controlPoint2: pt(113.984375, 28.097656))
    path.curve(to: pt(98.613281, 10.894531), controlPoint1: pt(112.023438, 20.398438), controlPoint2: pt(110.386719, 13.761719))
    path.line(to: pt(96.8125, 3.847656))
    path.curve(to: pt(122.246094, 9.5), controlPoint1: pt(96.8125, 3.847656), controlPoint2: pt(112.105469, 4.421875))
    path.curve(to: pt(134.757812, 23.183594), controlPoint1: pt(122.246094, 9.5), controlPoint2: pt(132.632812, 14.582031))
    path.curve(to: pt(121.265625, 50.378906), controlPoint1: pt(134.757812, 23.183594), controlPoint2: pt(138.109375, 36.289062))
    path.close()

    return path
}

func makeTemplateIcon() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: true) { rect in
        let pad: CGFloat = 1.0
        let scale = (rect.width - pad * 2.0) / 140.0
        let path = buildBrandPath(scale: scale, offsetX: pad, offsetY: pad)
        NSColor.black.setFill()
        path.fill()
        return true
    }
    image.isTemplate = true
    return image
}

func renderIconset(to directory: String) throws {
    let fm = FileManager.default
    try fm.createDirectory(atPath: directory, withIntermediateDirectories: true)
    let specs: [(String, Int)] = [
        ("icon_16x16.png", 16),
        ("icon_16x16@2x.png", 32),
        ("icon_32x32.png", 32),
        ("icon_32x32@2x.png", 64),
        ("icon_128x128.png", 128),
        ("icon_128x128@2x.png", 256),
        ("icon_256x256.png", 256),
        ("icon_256x256@2x.png", 512),
        ("icon_512x512.png", 512),
        ("icon_512x512@2x.png", 1024),
    ]
    let brandColor = NSColor(srgbRed: 2.0 / 255.0, green: 72.0 / 255.0, blue: 157.0 / 255.0, alpha: 1.0)
    let borderColor = NSColor(srgbRed: 2.0 / 255.0, green: 72.0 / 255.0, blue: 157.0 / 255.0, alpha: 0.16)

    for (filename, pixels) in specs {
        let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: pixels,
            pixelsHigh: pixels,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .calibratedRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        )!
        rep.size = NSSize(width: pixels, height: pixels)

        NSGraphicsContext.saveGraphicsState()
        let ctx = NSGraphicsContext(bitmapImageRep: rep)!
        ctx.imageInterpolation = .high
        NSGraphicsContext.current = ctx
        let cg = ctx.cgContext
        cg.translateBy(x: 0, y: CGFloat(pixels))
        cg.scaleBy(x: 1, y: -1)

        let sz = CGFloat(pixels)
        let margin = sz * 0.08
        let cardSize = sz - margin * 2.0
        let cardRect = NSRect(x: margin, y: margin, width: cardSize, height: cardSize)
        let card = NSBezierPath(roundedRect: cardRect, xRadius: cardSize * 0.225, yRadius: cardSize * 0.225)
        NSColor.white.setFill()
        card.fill()
        borderColor.setStroke()
        card.lineWidth = max(1.0, sz * 0.015)
        card.stroke()

        let pad = sz * 0.19
        let scale = (sz - pad * 2.0) / 140.0
        let brand = buildBrandPath(scale: scale, offsetX: pad, offsetY: pad)
        brandColor.setFill()
        brand.fill()

        NSGraphicsContext.restoreGraphicsState()

        let png = rep.representation(using: .png, properties: [:])!
        let outURL = URL(fileURLWithPath: directory).appendingPathComponent(filename)
        try png.write(to: outURL)
    }
}

func showAlertFromStdin() {
    var title = "Course Pilot"
    var message = "启动失败"
    let data = FileHandle.standardInput.readDataToEndOfFile()
    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let t = obj["title"] as? String, !t.isEmpty { title = t }
        if let m = obj["message"] as? String, !m.isEmpty { message = m }
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = title
    alert.informativeText = message
    alert.addButton(withTitle: "确定")
    alert.runModal()
}

final class TrayDelegate: NSObject, NSApplicationDelegate {
    var statusItem: NSStatusItem!
    var statusMenuItem: NSMenuItem!
    var powerObserver: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.image = makeTemplateIcon()
            button.toolTip = "Course Pilot · 就绪"
        }

        let menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "Course Pilot · 就绪", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(NSMenuItem.separator())

        let openItem = NSMenuItem(title: "打开工作台", action: #selector(onOpen), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)

        let dataItem = NSMenuItem(title: "打开数据目录", action: #selector(onOpenData), keyEquivalent: "")
        dataItem.target = self
        menu.addItem(dataItem)

        let logsItem = NSMenuItem(title: "打开日志目录", action: #selector(onOpenLogs), keyEquivalent: "")
        logsItem.target = self
        menu.addItem(logsItem)

        menu.addItem(NSMenuItem.separator())

        let exitItem = NSMenuItem(title: "退出", action: #selector(onExit), keyEquivalent: "")
        exitItem.target = self
        menu.addItem(exitItem)

        statusItem.menu = menu

        powerObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willPowerOffNotification,
            object: nil,
            queue: .main
        ) { _ in
            writeJSON(["type": "action", "action": "exit"])
        }

        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                guard let data = line.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let kind = obj["type"] as? String else { continue }
                if kind == "quit" {
                    break
                }
                if kind == "status" {
                    let text = obj["text"] as? String
                    let tooltip = obj["tooltip"] as? String
                    DispatchQueue.main.async {
                        if let t = text, !t.isEmpty {
                            self?.statusMenuItem.title = t
                        }
                        if let tip = tooltip, !tip.isEmpty {
                            self?.statusItem.button?.toolTip = tip
                        }
                    }
                }
            }
            DispatchQueue.main.async {
                if let item = self?.statusItem {
                    NSStatusBar.system.removeStatusItem(item)
                }
                NSApp.terminate(nil)
            }
        }

        writeJSON(["type": "ready"])
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let obs = powerObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(obs)
        }
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
        }
    }

    @objc func onOpen() {
        writeJSON(["type": "action", "action": "open"])
    }

    @objc func onOpenData() {
        writeJSON(["type": "action", "action": "open-data"])
    }

    @objc func onOpenLogs() {
        writeJSON(["type": "action", "action": "open-logs"])
    }

    @objc func onExit() {
        writeJSON(["type": "action", "action": "exit"])
    }
}

let args = CommandLine.arguments
if args.count >= 3 && args[1] == "--render-iconset" {
    do {
        try renderIconset(to: args[2])
        exit(0)
    } catch {
        fputs("render-iconset failed: \(error)\n", stderr)
        exit(1)
    }
}
if args.count >= 2 && args[1] == "--alert" {
    showAlertFromStdin()
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = TrayDelegate()
app.delegate = delegate
app.run()
