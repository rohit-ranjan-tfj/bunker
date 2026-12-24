// Apple Reminders and Calendar, for the Bunker server.
//
// The server cannot ask macOS for these itself: macOS gives the permission to an app, by name, and shows the
// user that name. So the server opens this program as `Bunker events <request.json> <answer.json>`; it does the
// one thing asked, writes the answer and quits. The permission then belongs to Bunker.app, whoever started the
// server. Both files are in the temporary folder, so this never touches the user's own folders.
//
// Requests: {"op":"status"}, {"op":"request","what":"reminders"|"calendar"}, {"op":"lists"},
// {"op":"events","from":ms,"to":ms}, {"op":"reminders","to":ms}, {"op":"addReminder","title":…,"due":ms,
// "notes":…,"list":…}, {"op":"updateReminder","id":…,"due":ms,"title":…}, {"op":"removeReminder","id":…}.
// Answers: {"ok":true,…} or {"ok":false,"code":…,"error":…}.

import AppKit
import EventKit

final class Events: NSObject, NSApplicationDelegate {
    private let store = EKEventStore()
    private let request: [String: Any]
    private let answerFile: URL

    init(request: URL, answer: URL) {
        let data = (try? Data(contentsOf: request)) ?? Data()
        self.request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        answerFile = answer
    }

    /// Runs one request and never returns: the answer is written and the program ends.
    static func run(_ arguments: [String]) -> Never {
        guard arguments.count >= 2 else {
            FileHandle.standardError.write(Data("usage: Bunker events <request.json> <answer.json>\n".utf8))
            exit(2)
        }
        let events = Events(request: URL(fileURLWithPath: arguments[0]), answer: URL(fileURLWithPath: arguments[1]))
        let app = NSApplication.shared
        app.delegate = events
        // No Dock icon and no menus, but able to show the question macOS asks about permission.
        app.setActivationPolicy(.accessory)
        app.run()
        exit(0)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let op = request["op"] as? String ?? ""
        // Waiting for the user to answer macOS's question may take minutes; everything else is quick.
        let limit: TimeInterval = op == "request" ? 300 : 20
        DispatchQueue.main.asyncAfter(deadline: .now() + limit) { [weak self] in
            self?.fail("timeout", op == "request" ? "macOS's question was not answered." : "Reminders and Calendar took too long to answer.")
        }
        handle(op)
    }

    // MARK: Answers

    private func finish(_ answer: [String: Any]) -> Never {
        let data = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data("{\"ok\":false}".utf8)
        try? data.write(to: answerFile, options: .atomic)
        exit(0)
    }

    private func done(_ fields: [String: Any] = [:]) -> Never {
        finish(fields.merging(["ok": true]) { _, ok in ok })
    }

    private func fail(_ code: String, _ message: String) -> Never {
        finish(["ok": false, "code": code, "error": message])
    }

    private static func word(_ status: EKAuthorizationStatus) -> String {
        switch status {
        case .notDetermined: return "undetermined"
        case .restricted: return "restricted"
        case .denied: return "denied"
        case .fullAccess: return "allowed"
        case .writeOnly: return "write-only"
        @unknown default: return "unknown"
        }
    }

    private var status: [String: Any] {
        ["reminders": Self.word(EKEventStore.authorizationStatus(for: .reminder)),
         "calendar": Self.word(EKEventStore.authorizationStatus(for: .event))]
    }

    /// Stops with the reason when the user has not allowed this kind of thing.
    private func need(_ type: EKEntityType) {
        let status = EKEventStore.authorizationStatus(for: type)
        if status == .fullAccess { return }
        let what = type == .reminder ? "Reminders" : "Calendar"
        fail(Self.word(status), "Bunker is not allowed to use \(what) yet.")
    }

    private func millis(_ date: Date?) -> Any { date.map { Int($0.timeIntervalSince1970 * 1000) } ?? NSNull() }
    private func date(_ name: String) -> Date? {
        (request[name] as? Double).map { Date(timeIntervalSince1970: $0 / 1000) }
    }
    private func text(_ name: String) -> String { (request[name] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }

    // MARK: Requests

    private func handle(_ op: String) {
        switch op {
        case "status":
            done(status)
        case "request":
            ask(text("what") == "calendar" ? .event : .reminder)
        case "lists":
            let reminders = EKEventStore.authorizationStatus(for: .reminder) == .fullAccess
            let calendar = EKEventStore.authorizationStatus(for: .event) == .fullAccess
            done(["reminderLists": reminders ? store.calendars(for: .reminder).map(\.title) : [],
                  "defaultList": reminders ? (store.defaultCalendarForNewReminders()?.title ?? "") : "",
                  "calendars": calendar ? store.calendars(for: .event).map(\.title) : []])
        case "events":
            events()
        case "reminders":
            reminders()
        case "addReminder":
            addReminder()
        case "updateReminder":
            updateReminder()
        case "removeReminder":
            removeReminder()
        default:
            fail("unknown", "Bunker's helper does not know \"\(op)\".")
        }
    }

    /// Has macOS ask the user. Only the user can answer; this waits for them.
    private func ask(_ type: EKEntityType) {
        if EKEventStore.authorizationStatus(for: type) != .notDetermined { done(status) }
        NSApp.activate(ignoringOtherApps: true)
        let answered: (Bool, Error?) -> Void = { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self else { exit(0) }
                self.done(self.status)
            }
        }
        if type == .reminder {
            store.requestFullAccessToReminders(completion: answered)
        } else {
            store.requestFullAccessToEvents(completion: answered)
        }
    }

    private func events() {
        need(.event)
        guard let from = date("from"), let to = date("to"), to > from else { fail("invalid", "Give from and to.") }
        let found = store.events(matching: store.predicateForEvents(withStart: from, end: to, calendars: nil))
            .sorted { $0.startDate < $1.startDate }
            .prefix(200)
        done(["events": found.map { event -> [String: Any] in
            ["title": event.title ?? "", "start": millis(event.startDate), "end": millis(event.endDate),
             "allDay": event.isAllDay, "calendar": event.calendar?.title ?? "",
             "location": String((event.location ?? "").prefix(120))]
        }])
    }

    private func due(_ reminder: EKReminder) -> Date? {
        reminder.dueDateComponents.flatMap { Calendar.current.date(from: $0) }
    }

    /// What is not yet done and due by `to`, overdue ones included. Without `to`, everything not yet done.
    private func reminders() {
        need(.reminder)
        let predicate = store.predicateForIncompleteReminders(withDueDateStarting: nil, ending: date("to"), calendars: nil)
        store.fetchReminders(matching: predicate) { [weak self] found in
            DispatchQueue.main.async {
                guard let self else { exit(0) }
                let listed = (found ?? []).prefix(300).map { reminder -> [String: Any] in
                    ["id": reminder.calendarItemIdentifier, "title": reminder.title ?? "",
                     "due": self.millis(self.due(reminder)), "timed": reminder.dueDateComponents?.hour != nil,
                     "list": reminder.calendar?.title ?? ""]
                }
                self.done(["reminders": listed])
            }
        }
    }

    private func setDue(_ reminder: EKReminder, _ due: Date?) {
        (reminder.alarms ?? []).forEach { reminder.removeAlarm($0) }
        guard let due else {
            reminder.dueDateComponents = nil
            return
        }
        reminder.dueDateComponents = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: due)
        // The alarm is what makes the phone and the Mac say so at that time.
        reminder.addAlarm(EKAlarm(absoluteDate: due))
    }

    private func addReminder() {
        need(.reminder)
        let title = text("title")
        if title.isEmpty { fail("invalid", "A reminder needs a title.") }
        let reminder = EKReminder(eventStore: store)
        reminder.title = title
        let wanted = text("list")
        let list = store.calendars(for: .reminder).first { $0.title == wanted && $0.allowsContentModifications }
        guard let calendar = list ?? store.defaultCalendarForNewReminders() else {
            fail("no-list", "There is no list in Reminders to put it in.")
        }
        reminder.calendar = calendar
        let notes = text("notes")
        if !notes.isEmpty { reminder.notes = notes }
        setDue(reminder, date("due"))
        do {
            try store.save(reminder, commit: true)
        } catch {
            fail("failed", error.localizedDescription)
        }
        done(["id": reminder.calendarItemIdentifier, "list": calendar.title])
    }

    private func found() -> EKReminder {
        need(.reminder)
        guard let reminder = store.calendarItem(withIdentifier: text("id")) as? EKReminder else {
            fail("gone", "That reminder is no longer in Reminders.")
        }
        return reminder
    }

    private func updateReminder() {
        let reminder = found()
        let title = text("title")
        if !title.isEmpty { reminder.title = title }
        setDue(reminder, date("due"))
        reminder.isCompleted = false
        do {
            try store.save(reminder, commit: true)
        } catch {
            fail("failed", error.localizedDescription)
        }
        done(["id": reminder.calendarItemIdentifier])
    }

    private func removeReminder() {
        let reminder = found()
        do {
            try store.remove(reminder, commit: true)
        } catch {
            fail("failed", error.localizedDescription)
        }
        done()
    }
}
