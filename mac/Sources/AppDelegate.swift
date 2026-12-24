// The app itself: one window, the menus, and the item in the menu bar.

import AppKit
import ServiceManagement

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private let server = Server.find()
    private var web: Web?
    private var window: NSWindow?
    private var notice: NSView?
    private var item: NSStatusItem?
    private var state = Server.State()
    private var working: String?
    private var timer: Timer?
    /// Set by `Bunker check <file.png>`: where the self-test writes what it saw.
    var check: URL?

    // MARK: Start and end

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = mainMenu()
        makeStatusItem()
        makeWindow()
        guard server != nil else {
            show(message: "Bunker's folder was not found",
                 detail: "Keep Bunker.app beside the bunker folder, or build it again there with: bin/bunker app",
                 retry: false)
            return
        }
        openBunker()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.refresh() }
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Closing the window leaves Bunker running, with its item in the menu bar.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { showWindow() }
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: The window

    private func makeWindow() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = "Bunker"
        window.minSize = NSSize(width: 420, height: 520)
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("Bunker")
        window.contentView = NSView()
        self.window = window
        if let server {
            let web = Web(port: server.port)
            self.web = web
            fill(with: web.view)
            web.view.isHidden = true
        }
        window.makeKeyAndOrderFront(nil)
    }

    private func fill(with view: NSView) {
        guard let content = window?.contentView else { return }
        view.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(view)
        NSLayoutConstraint.activate([
            view.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            view.topAnchor.constraint(equalTo: content.topAnchor),
            view.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])
    }

    /// Words in the middle of the window while there is no page to show: starting, stopped, or what went wrong.
    private func show(message: String, detail: String = "", busy: Bool = false, retry: Bool = true) {
        notice?.removeFromSuperview()
        web?.view.isHidden = true
        let title = NSTextField(labelWithString: message)
        title.font = .systemFont(ofSize: 17, weight: .semibold)
        let body = NSTextField(wrappingLabelWithString: detail)
        // What a failed start printed is set as a log; a sentence to the user is set as a sentence.
        body.font = detail.contains("\n") ? .monospacedSystemFont(ofSize: 11, weight: .regular) : .systemFont(ofSize: 13)
        body.alignment = detail.contains("\n") ? .left : .center
        body.textColor = .secondaryLabelColor
        body.isSelectable = true
        body.preferredMaxLayoutWidth = 560
        let stack = NSStackView(views: [title])
        stack.orientation = .vertical
        stack.spacing = 12
        if busy {
            let spinner = NSProgressIndicator()
            spinner.style = .spinning
            spinner.controlSize = .small
            spinner.startAnimation(nil)
            stack.insertArrangedSubview(spinner, at: 0)
        }
        if !detail.isEmpty { stack.addArrangedSubview(body) }
        if retry && !busy {
            let button = NSButton(title: "Start Bunker", target: self, action: #selector(openBunker))
            button.bezelStyle = .rounded
            button.keyEquivalent = "\r"
            stack.addArrangedSubview(button)
        }
        guard let content = window?.contentView else { return }
        stack.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 600),
        ])
        notice = stack
    }

    private func showPage() {
        notice?.removeFromSuperview()
        notice = nil
        web?.view.isHidden = false
    }

    private func showWindow() {
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: What the menus do

    /// Starts Bunker if it is not running, signs the window in, and brings it forward.
    @objc func openBunker() {
        showWindow()
        guard let server, working == nil else { return }
        // A window that already shows Bunker is left as it is: the conversation on screen stays.
        if state.running, web?.view.isHidden == false, web?.view.url != nil { return }
        working = "Starting…"
        show(message: "Starting Bunker…", detail: folderQuestion(server), busy: true)
        refreshMenuBar()
        server.link { [weak self] url, output in
            guard let self else { return }
            self.working = nil
            if let url {
                self.web?.open(link: url)
                self.showPage()
            } else {
                let refused = output.contains("Operation not permitted")
                self.show(message: "Bunker did not start",
                          detail: refused
                              ? "macOS is not letting Bunker read its own folder. Allow it in System Settings, Privacy & Security, Files and Folders, Bunker, then start again."
                              : String(output.suffix(1200)))
            }
            self.refresh()
            if self.check != nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 8) { self.writeCheck() }
            }
        }
    }

    /// macOS asks before an app reads Documents, Desktop or Downloads, and waits for the answer. When Bunker's
    /// folder is in one of them, the window says so, since the question can appear behind it.
    private func folderQuestion(_ server: Server) -> String {
        let home = NSHomeDirectory()
        let guarded = ["Documents", "Desktop", "Downloads"].first { server.root.path.hasPrefix("\(home)/\($0)/") }
        guard let guarded else { return "" }
        return "If macOS asks whether Bunker may use files in your \(guarded) folder, choose Allow: Bunker's own folder is there."
    }

    /// The self-test's report: a picture of the page, and a text file with the page's address and the menu's lines.
    private func writeCheck() {
        guard let check, let view = web?.view else { return NSApp.terminate(nil) }
        let menu = NSMenu()
        menuNeedsUpdate(menu)
        let lines = menu.items.map { $0.isSeparatorItem ? "---" : "\($0.state == .on ? "✓ " : "")\($0.title)" }
        var address = URLComponents(url: view.url ?? URL(fileURLWithPath: "/"), resolvingAgainstBaseURL: false)
        address?.fragment = nil
        address?.query = nil
        let report = ["page: \(address?.string ?? "none")", "title: \(view.title ?? "")",
                      "showing: \(view.isHidden ? "a notice" : "the page")", "menu:"] + lines
        try? report.joined(separator: "\n").write(to: check.appendingPathExtension("txt"), atomically: true, encoding: .utf8)
        view.takeSnapshot(with: nil) { image, _ in
            if let tiff = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff) {
                try? bitmap.representation(using: .png, properties: [:])?.write(to: check)
            }
            NSApp.terminate(nil)
        }
    }

    @objc func openInBrowser() {
        server?.link { url, _ in
            if let url { NSWorkspace.shared.open(url) }
        }
    }

    @objc func stopBunker() {
        guard let server, working == nil else { return }
        working = "Stopping…"
        refreshMenuBar()
        server.run("stop") { [weak self] _ in
            guard let self else { return }
            self.working = nil
            self.show(message: "Bunker is stopped", detail: "Its models are out of memory.")
            self.refresh()
        }
    }

    @objc func restartBunker() {
        guard let server, working == nil else { return }
        working = "Restarting…"
        show(message: "Restarting Bunker…", busy: true)
        refreshMenuBar()
        server.run("stop") { [weak self] _ in
            self?.working = nil
            self?.state = Server.State()
            self?.openBunker()
        }
    }

    @objc func reloadPage() {
        guard state.running else { return openBunker() }
        web?.view.reload()
    }

    @objc func signInAgain() {
        server?.link { [weak self] url, _ in
            guard let self, let url else { return }
            self.web?.open(link: url)
            self.showPage()
        }
    }

    @objc func zoomIn() { web?.view.pageZoom = min((web?.view.pageZoom ?? 1) + 0.1, 2) }
    @objc func zoomOut() { web?.view.pageZoom = max((web?.view.pageZoom ?? 1) - 0.1, 0.6) }
    @objc func zoomReset() { web?.view.pageZoom = 1 }

    /// Opening at login is the user's choice alone: this runs only when they pick the menu item.
    @objc func toggleLogin() {
        let service = SMAppService.mainApp
        do {
            if service.status == .enabled {
                try service.unregister()
            } else {
                try service.register()
            }
        } catch {
            let alert = NSAlert()
            alert.messageText = "macOS did not change the login setting"
            alert.informativeText = "\(error.localizedDescription)\n\nYou can also add Bunker under System Settings, General, Login Items."
            alert.runModal()
        }
    }

    /// Quitting stops the server too, so its models leave memory.
    @objc func quitAll() {
        guard let server, state.running else { return NSApp.terminate(nil) }
        working = "Stopping…"
        show(message: "Stopping Bunker…", busy: true)
        refreshMenuBar()
        server.run("stop") { _ in NSApp.terminate(nil) }
    }

    /// Quits the app and leaves the server running: reminders, schedules and phone access go on.
    @objc func quitAppOnly() { NSApp.terminate(nil) }

    // MARK: The menu bar item

    private func makeStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = Self.mark(running: false)
        item.button?.toolTip = "Bunker"
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        self.item = item
    }

    private func refresh() {
        guard let server else { return }
        server.state { [weak self] state in
            guard let self else { return }
            let stopped = self.state.running && !state.running
            self.state = state
            // The server went away while its page was showing (stopped from a terminal, say).
            if stopped, self.working == nil, self.web?.view.isHidden == false {
                self.show(message: "Bunker is stopped", detail: "Its models are out of memory.")
            }
            self.refreshMenuBar()
        }
    }

    private func refreshMenuBar() {
        item?.button?.image = Self.mark(running: state.running)
        item?.button?.toolTip = working ?? (state.running ? "Bunker is running" : "Bunker is stopped")
    }

    private static func gigabytes(_ bytes: Double) -> String { String(format: "%.1f", bytes / 1_073_741_824) }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let add = { (title: String, action: Selector?, key: String) -> NSMenuItem in
            let entry = NSMenuItem(title: title, action: action, keyEquivalent: key)
            entry.target = action == nil ? nil : self
            menu.addItem(entry)
            return entry
        }
        guard server != nil else {
            _ = add("Bunker's folder was not found", nil, "")
            menu.addItem(.separator())
            _ = add("Quit Bunker", #selector(quitAppOnly), "q")
            return
        }
        _ = add(working ?? (state.running ? "Bunker is running" : "Bunker is stopped"), nil, "")
        if state.running {
            // The id is a path of who made the model; its last part is the name people know it by.
            let model = state.model.map { "In memory: \($0.split(separator: "/").last.map(String.init) ?? $0)\(state.busy ? ", working" : "")" }
                ?? "No model in memory"
            _ = add(model, nil, "")
            if let used = state.usedBytes, let total = state.totalBytes, total > 0 {
                _ = add("Memory in use: \(Self.gigabytes(used)) of \(Self.gigabytes(total)) GB", nil, "")
            }
        }
        menu.addItem(.separator())
        _ = add("Open Bunker", #selector(openBunker), "o")
        _ = add("Open in Browser", #selector(openInBrowser), "")
        menu.addItem(.separator())
        if state.running {
            _ = add("Stop Bunker", #selector(stopBunker), "")
            _ = add("Restart Bunker", #selector(restartBunker), "")
        } else {
            _ = add("Start Bunker", #selector(openBunker), "")
        }
        menu.addItem(.separator())
        let login = add("Open at Login", #selector(toggleLogin), "")
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(.separator())
        _ = add("Quit and Stop Bunker", #selector(quitAll), "q")
        _ = add("Quit, Keep Bunker Running", #selector(quitAppOnly), "")
    }

    /// Bunker's mark, drawn for the menu bar: a dome with a door on a line. Fainter while Bunker is stopped.
    private static func mark(running: Bool) -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            let scale: CGFloat = 18.0 / 64.0
            let point = { (x: CGFloat, y: CGFloat) in NSPoint(x: x * scale, y: (64 - y) * scale) }
            NSColor.black.withAlphaComponent(running ? 1 : 0.45).set()
            let dome = NSBezierPath()
            dome.move(to: point(13, 45))
            dome.line(to: point(13, 30))
            dome.appendArc(withCenter: point(32, 30), radius: 19 * scale, startAngle: 180, endAngle: 0, clockwise: true)
            dome.line(to: point(51, 45))
            dome.lineWidth = 5.5 * scale
            dome.lineCapStyle = .round
            dome.stroke()
            let ground = NSBezierPath()
            ground.move(to: point(8, 48))
            ground.line(to: point(56, 48))
            ground.lineWidth = 5.5 * scale
            ground.lineCapStyle = .round
            ground.stroke()
            let door = NSRect(x: 26.5 * scale, y: (64 - 47) * scale, width: 11 * scale, height: 12 * scale)
            NSBezierPath(roundedRect: door, xRadius: 2 * scale, yRadius: 2 * scale).fill()
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = running ? "Bunker, running" : "Bunker, stopped"
        return image
    }

    // MARK: The menus at the top of the screen

    private func mainMenu() -> NSMenu {
        let main = NSMenu()
        let entry = { (menu: NSMenu, title: String, action: Selector?, key: String, mine: Bool) -> NSMenuItem in
            let made = NSMenuItem(title: title, action: action, keyEquivalent: key)
            if mine { made.target = self }
            menu.addItem(made)
            return made
        }
        let attach = { (menu: NSMenu) in
            let holder = NSMenuItem()
            holder.submenu = menu
            main.addItem(holder)
        }

        let appMenu = NSMenu()
        _ = entry(appMenu, "About Bunker", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "", false)
        appMenu.addItem(.separator())
        _ = entry(appMenu, "Hide Bunker", #selector(NSApplication.hide(_:)), "h", false)
        let others = entry(appMenu, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", false)
        others.keyEquivalentModifierMask = [.command, .option]
        _ = entry(appMenu, "Show All", #selector(NSApplication.unhideAllApplications(_:)), "", false)
        appMenu.addItem(.separator())
        _ = entry(appMenu, "Quit and Stop Bunker", #selector(quitAll), "q", true)
        let keep = entry(appMenu, "Quit, Keep Bunker Running", #selector(quitAppOnly), "q", true)
        keep.keyEquivalentModifierMask = [.command, .option]
        attach(appMenu)

        let file = NSMenu(title: "File")
        _ = entry(file, "Open Bunker", #selector(openBunker), "o", true)
        _ = entry(file, "Open in Browser", #selector(openInBrowser), "", true)
        file.addItem(.separator())
        _ = entry(file, "Close Window", #selector(NSWindow.performClose(_:)), "w", false)
        attach(file)

        // Without these, copy, paste and undo do nothing in a web view.
        let edit = NSMenu(title: "Edit")
        _ = entry(edit, "Undo", Selector(("undo:")), "z", false)
        let redo = entry(edit, "Redo", Selector(("redo:")), "z", false)
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        _ = entry(edit, "Cut", #selector(NSText.cut(_:)), "x", false)
        _ = entry(edit, "Copy", #selector(NSText.copy(_:)), "c", false)
        _ = entry(edit, "Paste", #selector(NSText.paste(_:)), "v", false)
        _ = entry(edit, "Select All", #selector(NSText.selectAll(_:)), "a", false)
        attach(edit)

        let view = NSMenu(title: "View")
        _ = entry(view, "Reload", #selector(reloadPage), "r", true)
        _ = entry(view, "Sign In Again", #selector(signInAgain), "", true)
        view.addItem(.separator())
        _ = entry(view, "Actual Size", #selector(zoomReset), "0", true)
        _ = entry(view, "Zoom In", #selector(zoomIn), "+", true)
        _ = entry(view, "Zoom Out", #selector(zoomOut), "-", true)
        view.addItem(.separator())
        let full = entry(view, "Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", false)
        full.keyEquivalentModifierMask = [.command, .control]
        attach(view)

        let bunker = NSMenu(title: "Bunker")
        _ = entry(bunker, "Start Bunker", #selector(openBunker), "", true)
        _ = entry(bunker, "Stop Bunker", #selector(stopBunker), "", true)
        _ = entry(bunker, "Restart Bunker", #selector(restartBunker), "", true)
        attach(bunker)

        let windowMenu = NSMenu(title: "Window")
        _ = entry(windowMenu, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m", false)
        _ = entry(windowMenu, "Zoom", #selector(NSWindow.performZoom(_:)), "", false)
        attach(windowMenu)
        NSApp.windowsMenu = windowMenu
        return main
    }
}
