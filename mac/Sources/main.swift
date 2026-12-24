// Bunker for the Mac: an app with a window and a menu-bar item around the Bunker server that runs on this Mac.
//
// The app holds no logic of Bunker's own. It starts and stops the server with `bin/bunker`, shows the web app
// in a window, and says in the menu bar whether Bunker is running.

import AppKit

let arguments = Array(CommandLine.arguments.dropFirst())
// A second, short life: asked by the server for one thing from Reminders or Calendar, it answers and quits.
if arguments.first == "events" {
    Events.run(Array(arguments.dropFirst()))
}

let app = NSApplication.shared
let delegate = AppDelegate()
// `Bunker check <file.png>` is the build's own test: the app opens as usual, saves a picture of its page and the
// lines of its menu-bar menu beside it, and quits. The server is left as it was.
if arguments.first == "check", arguments.count > 1 {
    delegate.check = URL(fileURLWithPath: arguments[1])
}
app.delegate = delegate
// The bundle says "no Dock icon" so that short-lived helper runs of this program never flash one.
// The app proper asks for its Dock icon and menus here.
app.setActivationPolicy(.regular)
app.run()
