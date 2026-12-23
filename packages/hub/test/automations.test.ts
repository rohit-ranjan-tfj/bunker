import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Automation, AutomationPreview, AutomationsInfo, HubEvent, InboxInfo } from "../src/api"
import { createAutomations } from "../src/automations"
import { createDb } from "../src/db"
import { resolveHome } from "../src/home"
import { createInbox } from "../src/inbox"
import { createRouter } from "../src/router"
import type { RunInput, RunOutput } from "../src/sessions"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe("automations", () => {
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((stop) => stop()))
  })

  async function start(input: { run?: (request: RunInput) => Promise<RunOutput> } = {}) {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "bunker-automations-")))
    const home = resolveHome(dir)
    const db = createDb(home.db)
    const router = createRouter("/api/bunker")
    // Thursday 24 December 2026, 08:00 on this machine's clock.
    const clock = { now: new Date(2026, 11, 24, 8, 0).getTime() }
    const events: HubEvent[] = []
    const notices: string[] = []
    const asked: RunInput[] = []
    const inbox = createInbox({
      db,
      router,
      emit: (event) => events.push(event),
      notify: (title, body) => notices.push(`${title}: ${body}`),
      now: () => clock.now,
    })
    const automations = createAutomations({
      home,
      db,
      router,
      emit: (event) => events.push(event),
      inbox,
      sessions: {
        run: (request) => {
          asked.push(request)
          return (
            input.run?.(request) ??
            Promise.resolve({ sessionID: "ses_test", text: "Three files changed.", rejected: [], seconds: 4 })
          )
        },
      },
      defaultModel: () => "fake/fake-small",
      templates: () => ["vote"],
      swarm: async (request) => ({ id: "run-1", status: "done", text: `Result of ${request.template}` }),
      now: () => clock.now,
    })
    cleanup.push(async () => {
      automations.close()
      db.close()
      await rm(dir, { recursive: true, force: true })
    })
    const call = async <T>(method: string, route: string, body?: unknown) => {
      const response = await router.fetch(
        new Request(`http://bunker.test/api/bunker${route}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      return { status: response.status, body: (await response.json()) as T }
    }
    const list = async () => (await call<AutomationsInfo>("GET", "/automations")).body.automations
    const inboxNow = async () => (await call<InboxInfo>("GET", "/inbox")).body
    return { dir, home, clock, events, notices, asked, automations, call, list, inboxNow }
  }

  const remind = (text: string, when: string, repeat?: string) => ({ when, repeat, action: { type: "remind", text } })

  test("a reminder waits for its time, then lands in the inbox and on the Mac, once", async () => {
    const { clock, call, list, inboxNow, notices, automations, events } = await start()
    const made = await call<Automation>("POST", "/automations", remind("Call the dentist", "in 10 minutes"))
    expect(made.status).toBe(200)
    expect(made.body).toMatchObject({
      name: "Call the dentist",
      status: "active",
      scheduleText: "Once",
      nextDue: clock.now + 10 * MINUTE,
      by: "user",
      asked: { when: "in 10 minutes", repeat: "" },
    })

    clock.now += 9 * MINUTE
    await automations.check()
    expect((await inboxNow()).items).toEqual([])

    clock.now += MINUTE
    await automations.check()
    const inbox = await inboxNow()
    expect(inbox.unread).toBe(1)
    expect(inbox.items[0]).toMatchObject({ kind: "reminder", title: "Call the dentist", read: false })
    expect(inbox.items[0].late).toBeUndefined()
    expect(notices).toEqual(["Reminder: Call the dentist"])
    expect((await list())[0]).toMatchObject({ status: "done", runs: 1, last: { outcome: "done" } })
    expect((await list())[0].nextDue).toBeUndefined()
    expect(events.some((event) => event.type === "inbox.updated" && event.arrived?.title === "Call the dentist")).toBe(
      true,
    )

    // Nothing happens twice.
    clock.now += HOUR
    await automations.check()
    expect((await inboxNow()).items.length).toBe(1)
  })

  test("a repeating reminder moves on to its next time", async () => {
    const { clock, call, list, automations, inboxNow } = await start()
    const made = (await call<Automation>("POST", "/automations", remind("Stand-up", "tomorrow 9am", "weekdays"))).body
    const friday = new Date(2026, 11, 25, 9, 0).getTime()
    expect(made.nextDue).toBe(friday)
    expect(made.scheduleText).toBe("Every weekday at 09:00")
    clock.now = friday + 5_000
    await automations.check()
    const after = (await list())[0]
    expect(after).toMatchObject({ status: "active", runs: 1 })
    // Friday's is done; the next weekday is Monday.
    expect(after.nextDue).toBe(new Date(2026, 11, 28, 9, 0).getTime())
    expect((await inboxNow()).items.length).toBe(1)
  })

  test("a weekday repeat starts on the first such day, not on the day that was named", async () => {
    const { call } = await start()
    const made = (await call<Automation>("POST", "/automations", remind("Review", "tomorrow 9am", "every monday"))).body
    expect(made.nextDue).toBe(new Date(2026, 11, 28, 9, 0).getTime())
  })

  test("what came due while Bunker was not running happens once, and says it is late", async () => {
    const { clock, call, list, automations, inboxNow } = await start()
    const made = (await call<Automation>("POST", "/automations", remind("Stretch", "", "every 2 hours"))).body
    const first = clock.now + 2 * HOUR
    expect(made.nextDue).toBe(first)
    // Two days pass with nothing running: 24 slots are missed.
    clock.now = first + 48 * HOUR + 30 * MINUTE
    await automations.check()
    const inbox = await inboxNow()
    expect(inbox.items.length).toBe(1)
    expect(inbox.items[0].late).toBe(48 * HOUR + 30 * MINUTE)
    // It keeps its phase: the next one is on the two-hour grid.
    expect((await list())[0].nextDue).toBe(first + 50 * HOUR)
  })

  test("an agent task runs in its own conversation with every question answered no, and reports to the inbox", async () => {
    const { clock, call, list, automations, inboxNow, asked, home, notices } = await start({
      run: async () => ({
        sessionID: "ses_42",
        text: "The notes folder has 3 new files.",
        rejected: ["shell rm -rf build"],
        seconds: 12,
      }),
    })
    const made = await call<Automation>("POST", "/automations", {
      name: "Morning notes",
      when: "tomorrow 8am",
      repeat: "daily",
      action: { type: "prompt", agent: "work", prompt: "Summarise what changed in my notes." },
    })
    expect(made.status).toBe(200)
    clock.now = made.body.nextDue ?? 0
    await automations.check()
    expect(asked).toEqual([
      {
        agent: "work",
        directory: home.work,
        model: "fake/fake-small",
        prompt: "Summarise what changed in my notes.",
        asks: "reject",
        timeoutMs: undefined,
      },
    ])
    const item = (await inboxNow()).items[0]
    expect(item).toMatchObject({
      kind: "result",
      title: "Morning notes",
      body: "The notes folder has 3 new files.",
      session: { id: "ses_42", agent: "work" },
      refused: ["shell rm -rf build"],
      automation: { name: "Morning notes" },
    })
    expect(notices).toEqual(["A task finished: Morning notes"])
    expect((await list())[0].last).toMatchObject({ outcome: "done", seconds: 12 })
    expect((await list())[0].last?.note).toContain("1 requests refused")
  })

  test("tasks that need a model run one at a time", async () => {
    const live = { now: 0, most: 0 }
    const { clock, call, automations } = await start({
      run: async () => {
        live.now += 1
        live.most = Math.max(live.most, live.now)
        await Bun.sleep(15)
        live.now -= 1
        return { sessionID: "ses", text: "ok", rejected: [], seconds: 0 }
      },
    })
    const task = (prompt: string) => ({ when: "in 5 minutes", action: { type: "prompt", agent: "chat", prompt } })
    await call("POST", "/automations", task("one"))
    await call("POST", "/automations", task("two"))
    await call("POST", "/automations", task("three"))
    clock.now += 5 * MINUTE
    await automations.check()
    expect(live.most).toBe(1)
  })

  test("a task that fails says why in the inbox", async () => {
    const { clock, call, list, automations, inboxNow, notices } = await start({
      run: async () => {
        throw new Error("The session ran out of time.")
      },
    })
    await call("POST", "/automations", {
      when: "in 1 minute",
      action: { type: "prompt", agent: "chat", prompt: "Write a long story" },
    })
    clock.now += MINUTE
    await automations.check()
    expect((await inboxNow()).items[0]).toMatchObject({
      kind: "failure",
      title: "Write a long story",
      body: "The session ran out of time.",
    })
    expect(notices).toEqual(["A task did not finish: Write a long story"])
    expect((await list())[0].last).toMatchObject({ outcome: "failed", note: "The session ran out of time." })
  })

  test("a task queued for the night gets the time and the model it was given", async () => {
    const { clock, call, asked, automations, inboxNow } = await start()
    const made = await call<Automation>("POST", "/automations", {
      when: "2026-12-25 01:00",
      action: {
        type: "prompt",
        agent: "chat",
        prompt: "Compare three ways to insulate a loft, in detail",
        model: "gguf/slow-but-good",
        minutes: 480,
      },
    })
    expect(made.status).toBe(200)
    expect(made.body.nextDue).toBe(new Date(2026, 11, 25, 1, 0).getTime())
    expect(made.body.action).toMatchObject({ minutes: 480, model: "gguf/slow-but-good" })

    clock.now = new Date(2026, 11, 25, 1, 0).getTime()
    await automations.check()
    expect(asked[0]).toMatchObject({ model: "gguf/slow-but-good", timeoutMs: 480 * MINUTE, asks: "reject" })
    expect((await inboxNow()).items[0]).toMatchObject({ kind: "result", title: made.body.name })

    const tooLong = await call<{ error: { message: string } }>("POST", "/automations", {
      when: "in 1 hour",
      action: { type: "prompt", agent: "chat", prompt: "x", minutes: 100_000 },
    })
    expect(tooLong.status).toBe(400)
    expect(tooLong.body.error.message).toContain("at most 720")
  })

  test("a swarm can be scheduled, and its result lands in the inbox with a way to open the run", async () => {
    const { clock, call, automations, inboxNow } = await start()
    const made = await call<Automation>("POST", "/automations", {
      when: "in 1 hour",
      action: { type: "swarm", template: "vote", input: { question: "Tabs or spaces?" } },
    })
    expect(made.body.name).toBe("Swarm: vote")
    expect(
      (await call("POST", "/automations", { when: "in 1 hour", action: { type: "swarm", template: "nope" } })).status,
    ).toBe(400)
    clock.now += HOUR
    await automations.check()
    expect((await inboxNow()).items[0]).toMatchObject({ kind: "result", body: "Result of vote", swarm: "run-1" })
  })

  test("pause holds it back, resume lets a missed one-off happen and a repeat wait for its next time", async () => {
    const { clock, call, list, automations, inboxNow } = await start()
    const once = (await call<Automation>("POST", "/automations", remind("Once", "in 10 minutes"))).body
    const often = (await call<Automation>("POST", "/automations", remind("Often", "", "every 30 minutes"))).body
    await call("POST", "/automations/pause", { id: once.id })
    await call("POST", "/automations/pause", { id: often.id })
    clock.now += 2 * HOUR
    await automations.check()
    expect((await inboxNow()).items).toEqual([])

    await call("POST", "/automations/resume", { id: once.id })
    await call("POST", "/automations/resume", { id: often.id })
    await automations.check()
    const inbox = await inboxNow()
    expect(inbox.items.map((item) => item.title)).toEqual(["Once"])
    const repeat = (await list()).find((item) => item.id === often.id)
    expect(repeat?.status).toBe("active")
    expect(repeat?.nextDue).toBeGreaterThan(clock.now)
  })

  test("run now does it at once and leaves the schedule alone", async () => {
    const { call, list, inboxNow } = await start()
    const made = (await call<Automation>("POST", "/automations", remind("Water the plants", "tomorrow 9am"))).body
    expect((await call("POST", "/automations/run", { id: made.id })).status).toBe(200)
    await Bun.sleep(10)
    expect((await inboxNow()).items.map((item) => item.title)).toEqual(["Water the plants"])
    expect((await list())[0]).toMatchObject({ status: "active", nextDue: made.nextDue, runs: 1 })
  })

  test("an automation can be changed and deleted", async () => {
    const { clock, call, list } = await start()
    const made = (await call<Automation>("POST", "/automations", remind("Old", "in 10 minutes"))).body
    const changed = await call<Automation>("PUT", "/automations", {
      id: made.id,
      ...remind("New", "in 2 hours", "hourly"),
    })
    expect(changed.body).toMatchObject({
      id: made.id,
      name: "New",
      scheduleText: "Every hour",
      nextDue: clock.now + 2 * HOUR,
    })
    expect((await call("DELETE", "/automations", { id: made.id })).status).toBe(200)
    expect(await list()).toEqual([])
    expect((await call("DELETE", "/automations", { id: made.id })).status).toBe(404)
  })

  test("what cannot be understood is refused with a sentence that says how to write it", async () => {
    const { call, dir } = await start()
    const refuse = async (body: unknown) => {
      const answer = await call<{ error: { message: string } }>("POST", "/automations", body)
      expect(answer.status).toBe(400)
      return answer.body.error.message
    }
    expect(await refuse(remind("x", ""))).toBe("Say when it should happen.")
    expect(await refuse(remind("x", "", "daily"))).toContain("tomorrow 9am")
    expect(await refuse(remind("x", "soonish"))).toContain("in 20 minutes")
    expect(await refuse(remind("x", "2020-01-01 09:00"))).toContain("in the past")
    expect(await refuse(remind("", "in 5 minutes"))).toBe("Say what the reminder is about.")
    expect(await refuse({ when: "in 5 minutes", action: { type: "prompt", agent: "root", prompt: "x" } })).toContain(
      "chat, work or code",
    )
    expect(await refuse({ when: "in 5 minutes", action: { type: "prompt", agent: "code", prompt: "x" } })).toContain(
      "project folder",
    )
    expect(
      await refuse({
        when: "in 5 minutes",
        action: { type: "prompt", agent: "code", prompt: "x", directory: path.join(dir, "missing") },
      }),
    ).toContain("There is no folder")
    expect(await refuse({ when: "in 5 minutes" })).toBe("Say what should happen.")
  })

  test("a preview says what a schedule means before anything is saved", async () => {
    const { call, list } = await start()
    const preview = (
      await call<AutomationPreview>("POST", "/automations/preview", { when: "tomorrow 9am", repeat: "daily" })
    ).body
    expect(preview.scheduleText).toBe("Every day at 09:00")
    expect(preview.times).toEqual([25, 26, 27].map((day) => new Date(2026, 11, day, 9, 0).getTime()))
    expect(
      (await call<AutomationPreview>("POST", "/automations/preview", { when: "in 1 hour" })).body.times.length,
    ).toBe(1)
    expect((await call("POST", "/automations/preview", { when: "whenever" })).status).toBe(400)
    expect(await list()).toEqual([])
  })

  test("an agent sets, lists and cancels reminders with one tool", async () => {
    const { automations, list, clock, inboxNow } = await start()
    const run = (args: Record<string, unknown>) => Promise.resolve(automations.tool.run(args))
    const set = await run({ text: "Take the bread out", when: "in 20 minutes" })
    expect(typeof set).toBe("string")
    expect(set as string).toContain("Reminder set for Thu 24 Dec 2026, 08:20 (in 20 minutes)")
    expect((await list())[0]).toMatchObject({ by: "agent", name: "Take the bread out" })

    const repeating = (await run({ text: "Vitamins", when: "tomorrow 8am", repeat: "daily" })) as string
    expect(repeating).toContain("then every day at 08:00")

    const listed = (await run({ action: "list" })) as string
    expect(listed).toContain("It is now Thu 24 Dec 2026, 08:00.")
    expect(listed).toContain('"Take the bread out", Thu 24 Dec 2026, 08:20')
    expect(listed).toContain('"Vitamins", Fri 25 Dec 2026, 08:00, every day at 08:00')

    const id = /Its id is (\w+)\./.exec(set as string)?.[1]
    expect(await run({ action: "cancel", id })).toBe('Cancelled the reminder "Take the bread out".')
    expect((await list()).map((item) => item.name)).toEqual(["Vitamins"])
    expect(await run({ action: "cancel", id: "zzzz" })).toMatchObject({ failed: true })

    // A time the tool cannot read comes back as a sentence the model can act on.
    const bad = await run({ text: "Something", when: "after lunch" })
    expect(bad).toMatchObject({ failed: true })
    expect((bad as { text: string }).text).toContain("It is now Thu 24 Dec 2026, 08:00.")
    expect((bad as { text: string }).text).toContain("tomorrow 9am")

    clock.now = new Date(2026, 11, 25, 8, 0).getTime()
    await automations.check()
    expect((await inboxNow()).items.map((item) => item.title)).toEqual(["Vitamins"])
  })

  test("inbox items can be marked read, all at once too, and read ones cleared", async () => {
    const { clock, call, automations, inboxNow } = await start()
    await call("POST", "/automations", remind("One", "in 1 minute"))
    await call("POST", "/automations", remind("Two", "in 2 minutes"))
    await call("POST", "/automations", remind("Three", "in 3 minutes"))
    clock.now += MINUTE
    await automations.check()
    clock.now += MINUTE
    await automations.check()
    clock.now += MINUTE
    await automations.check()
    const all = await inboxNow()
    expect(all.items.map((item) => item.title)).toEqual(["Three", "Two", "One"])
    expect(all.unread).toBe(3)

    const one = (await call<InboxInfo>("POST", "/inbox/read", { id: all.items[2].id })).body
    expect(one.unread).toBe(2)
    expect((await call<InboxInfo>("DELETE", "/inbox", { read: true })).body.items.map((item) => item.title)).toEqual([
      "Three",
      "Two",
    ])
    expect((await call<InboxInfo>("POST", "/inbox/read", { all: true })).body.unread).toBe(0)
    expect(
      (await call<InboxInfo>("DELETE", "/inbox", { id: all.items[0].id })).body.items.map((item) => item.title),
    ).toEqual(["Two"])
    expect((await call("DELETE", "/inbox", {})).status).toBe(400)
  })
})
