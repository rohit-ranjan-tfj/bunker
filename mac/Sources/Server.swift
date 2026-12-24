// Where Bunker's code is, and the few things the app asks of it: start, stop, a sign-in link, and how it is.

import Foundation

struct Server {
    /// The folder that holds `bin/bunker`.
    let root: URL
    let port: Int
    /// The data folder, where the server keeps its password.
    let home: URL

    var address: URL { URL(string: "http://127.0.0.1:\(port)")! }
    private var script: String { root.appendingPathComponent("bin/bunker").path }

    /// Looks beside the app first, so a Bunker folder that was moved still works, then where the app was built.
    static func find() -> Server? {
        let environment = ProcessInfo.processInfo.environment
        let recorded = Bundle.main.url(forResource: "root", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let beside = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("bunker")
        let candidates = [environment["BUNKER_ROOT"].map { URL(fileURLWithPath: $0) }, beside,
                          recorded.map { URL(fileURLWithPath: $0) }]
        let root = candidates.compactMap { $0 }.first {
            FileManager.default.isExecutableFile(atPath: $0.appendingPathComponent("bin/bunker").path)
        }
        guard let root else { return nil }
        let home = environment["BUNKER_HOME"].map { URL(fileURLWithPath: $0) }
            ?? root.deletingLastPathComponent().appendingPathComponent("data")
        return Server(root: root, port: Int(environment["BUNKER_PORT"] ?? "") ?? 4096, home: home)
    }

    struct Outcome {
        let ok: Bool
        let output: String
    }

    /// Runs `bin/bunker <command>` away from the main thread and hands back what it printed.
    func run(_ command: String, then: @escaping (Outcome) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/sh")
            process.arguments = [script, command]
            // An app opened from the Finder gets a bare PATH, without the folders Homebrew and bun install into.
            var environment = ProcessInfo.processInfo.environment
            let home = NSHomeDirectory()
            let extra = ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.bun/bin", "\(home)/.local/bin"]
            environment["PATH"] = (extra + [environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"]).joined(separator: ":")
            process.environment = environment
            let pipe = Pipe()
            process.standardOutput = pipe
            process.standardError = pipe
            process.standardInput = FileHandle.nullDevice
            do {
                try process.run()
            } catch {
                DispatchQueue.main.async { then(Outcome(ok: false, output: error.localizedDescription)) }
                return
            }
            // `start` leaves the server running with the pipe still open, so read until the script itself ends.
            var collected = Data()
            let reading = DispatchQueue(label: "bunker.output")
            pipe.fileHandleForReading.readabilityHandler = { handle in
                let chunk = handle.availableData
                reading.sync { collected.append(chunk) }
            }
            process.waitUntilExit()
            pipe.fileHandleForReading.readabilityHandler = nil
            let text = reading.sync { String(data: collected, encoding: .utf8) ?? "" }
            let outcome = Outcome(ok: process.terminationStatus == 0,
                                  output: text.trimmingCharacters(in: .whitespacesAndNewlines))
            DispatchQueue.main.async { then(outcome) }
        }
    }

    /// A link that signs one browser in, once. Starts the server if it is not running.
    func link(then: @escaping (URL?, String) -> Void) {
        run("link") { outcome in
            let last = outcome.output.split(separator: "\n").last.map(String.init) ?? ""
            let url = outcome.ok && last.hasPrefix("http") ? URL(string: last) : nil
            then(url, outcome.output)
        }
    }

    struct State {
        var running = false
        /// The model in memory, by its id, when there is one.
        var model: String?
        var busy = false
        var usedBytes: Double?
        var totalBytes: Double?
    }

    /// One read of the server. Calls back on the main thread with what it said and whether it answered at all.
    private func get(_ path: String, signedIn: Bool, then: @escaping ([String: Any]?, Bool) -> Void) {
        var request = URLRequest(url: address.appendingPathComponent(path), timeoutInterval: 3)
        if signedIn {
            // The same password `bin/bunker` signs in with. It is read from the data folder each time and kept nowhere.
            let file = home.appendingPathComponent("state/dev-password")
            guard let password = try? String(contentsOf: file, encoding: .utf8) else {
                return DispatchQueue.main.async { then(nil, false) }
            }
            let pair = "opencode:\(password.trimmingCharacters(in: .whitespacesAndNewlines))"
            request.setValue("Basic \(Data(pair.utf8).base64EncodedString())", forHTTPHeaderField: "Authorization")
        }
        let session = URLSession(configuration: .ephemeral)
        session.dataTask(with: request) { data, response, _ in
            let answered = response is HTTPURLResponse
            let object = data.flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]
            session.finishTasksAndInvalidate()
            DispatchQueue.main.async { then(object, answered) }
        }.resume()
    }

    /// Whether the server answers, and what it holds in memory. Calls back on the main thread.
    func state(then: @escaping (State) -> Void) {
        get("api/info", signedIn: false) { _, answered in
            guard answered else { return then(State()) }
            var state = State(running: true)
            let group = DispatchGroup()
            group.enter()
            get("api/bunker/engines", signedIn: true) { object, _ in
                let loaded = (object?["state"] as? [String: Any])?["loaded"] as? [String: Any]
                state.model = loaded?["id"] as? String
                state.busy = ((loaded?["active"] as? Int) ?? 0) > 0
                group.leave()
            }
            group.enter()
            get("api/bunker/status", signedIn: true) { object, _ in
                state.usedBytes = (object?["sample"] as? [String: Any])?["usedBytes"] as? Double
                state.totalBytes = (object?["system"] as? [String: Any])?["memoryBytes"] as? Double
                group.leave()
            }
            group.notify(queue: .main) { then(state) }
        }
    }
}
