// The arena: one question put to several of the models on this Mac, their answers side by side.
// The models take turns, because only one fits in memory at a time.

import { Markdown } from "@bunker/session-ui/markdown"
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js"
import type { ArenaAnswer, ArenaRun } from "@/hub/client"
import { useHub } from "@/hub/store"
import { describeError, seconds, shortDate, speed } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"

const MOST = 4

const lengths = [
  { tokens: 400, label: "Short answers" },
  { tokens: 1200, label: "Medium answers" },
  { tokens: 3000, label: "Long answers" },
] as const

const statusText: Record<ArenaAnswer["status"], string> = {
  waiting: "Waiting for its turn",
  loading: "Loading the model",
  writing: "Writing",
  done: "Done",
  failed: "Did not answer",
  stopped: "Stopped",
}

const dot = (status: ArenaAnswer["status"]) =>
  status === "done"
    ? "done"
    : status === "failed"
      ? "failed"
      : status === "stopped"
        ? "cancelled"
        : status === "waiting"
          ? undefined
          : "running"

export function ArenaPane(props: { onToggleSidebar: () => void; open?: string }) {
  const hub = useHub()
  const api = hub.api.arena
  const [problem, setProblem] = createSignal<string>()
  const [prompt, setPrompt] = createSignal("")
  const [chosen, setChosen] = createSignal<readonly string[]>([])
  const [thinking, setThinking] = createSignal(false)
  const [length, setLength] = createSignal<number>(1200)
  const [tick, setTick] = createSignal(0)

  const guard = <T,>(work: Promise<T>) =>
    work.catch((cause: unknown) => {
      setProblem(describeError(cause))
      return undefined
    })

  const [info, { refetch: reloadInfo }] = createResource(() => api.info().catch(() => undefined))
  const [run, { refetch: reloadRun, mutate: setRun }] = createResource(
    () => props.open,
    (id) => api.run(id).catch(() => undefined),
  )
  hub.on((event) => {
    if (event.type !== "arena.updated") return
    setTick((value) => value + 1)
  })
  // Words arrive several times a second; one read at a time is enough.
  const reading = { busy: false, again: false }
  createEffect(
    on(
      tick,
      () => {
        if (reading.busy) {
          reading.again = true
          return
        }
        reading.busy = true
        void Promise.all([props.open ? reloadRun() : undefined, reloadInfo()]).finally(() => {
          reading.busy = false
          if (!reading.again) return
          reading.again = false
          setTick((value) => value + 1)
        })
      },
      { defer: true },
    ),
  )

  const models = createMemo(() => hub.chatModels())
  // Start with the first two models chosen, once the list is known.
  const start = { done: false }
  createEffect(() => {
    const list = models()
    if (start.done || list.length < 2) return
    start.done = true
    // The scripted models of a test run are never the ones to compare when real ones are there.
    const real = list.filter((model) => model.engine !== "fake")
    setChosen((real.length >= 2 ? real : list).slice(0, 2).map((model) => model.id))
  })
  const toggle = (id: string) =>
    setChosen((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id].slice(-MOST)))

  const running = () => !!info()?.running
  const shown = createMemo(() => (props.open ? run.latest : undefined))
  const ready = () => prompt().trim().length > 0 && chosen().length >= 2 && !running()

  async function compare() {
    if (!ready()) return
    setProblem(undefined)
    const started = await guard(
      api.start({ prompt: prompt(), models: chosen(), thinking: thinking(), maxTokens: length() }),
    )
    if (!started) return
    setRun(started)
    void reloadInfo()
    navigate({ pane: "arena", id: started.id })
  }

  async function pick(current: ArenaRun, model: string) {
    const next = await guard(api.pick(current.id, current.picked === model ? undefined : model))
    if (next) setRun(next)
    void reloadInfo()
  }

  async function remove(id: string) {
    await guard(api.remove(id))
    if (props.open === id) navigate({ pane: "arena" })
    void reloadInfo()
  }

  function again(current: ArenaRun) {
    setPrompt(current.prompt)
    setThinking(current.thinking)
    setChosen(current.answers.map((answer) => answer.model).filter((id) => models().some((model) => model.id === id)))
    navigate({ pane: "arena" })
  }

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <Show when={props.open}>
          <button
            type="button"
            class="bk-icon-button"
            aria-label="Back to the arena"
            onClick={() => navigate({ pane: "arena" })}
          >
            <Icon name="back" />
          </button>
        </Show>
        <h1 class="bk-header-title bk-truncate">{shown()?.prompt ?? "Arena"}</h1>
        <span class="bk-grow" />
        <Show when={running()}>
          <button type="button" class="bk-button" data-variant="quiet" onClick={() => void guard(api.stop())}>
            Stop
          </button>
        </Show>
      </header>

      <div class="bk-page" data-wide={props.open ? "" : undefined}>
        <div class="bk-page-inner bk-arena">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <Show
            when={shown()}
            fallback={
              <>
                <Show
                  when={models().length >= 2}
                  fallback={
                    <div class="bk-empty">
                      <span class="bk-empty-icon">
                        <Icon name="columns" size={20} />
                      </span>
                      <strong>Two models are needed to compare</strong>
                      <span>Install another one in Models, then ask them both the same thing here.</span>
                      <button type="button" class="bk-button" onClick={() => navigate({ pane: "library" })}>
                        Open Models
                      </button>
                    </div>
                  }
                >
                  <form
                    class="bk-swarm-form"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void compare()
                    }}
                  >
                    <label class="bk-swarm-field">
                      <span>Ask every model the same thing</span>
                      <textarea
                        rows={3}
                        value={prompt()}
                        placeholder="Explain what a mortgage is to a ten-year-old"
                        onInput={(event) => setPrompt(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return
                          event.preventDefault()
                          void compare()
                        }}
                      />
                    </label>
                    <div class="bk-swarm-field">
                      <span>
                        Models <em>two to {MOST}</em>
                      </span>
                      <div class="bk-arena-models" role="group" aria-label="Models to compare">
                        <For each={models()}>
                          {(model) => (
                            <button
                              type="button"
                              class="bk-arena-model"
                              role="checkbox"
                              aria-checked={chosen().includes(model.id)}
                              onClick={() => toggle(model.id)}
                            >
                              <span class="bk-arena-check" aria-hidden="true">
                                <Icon name="check" size={11} />
                              </span>
                              <span class="bk-truncate">{model.name}</span>
                              <Show when={model.quant}>
                                <small>{model.quant}</small>
                              </Show>
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                    <div class="bk-arena-foot">
                      <select
                        class="bk-select"
                        aria-label="Length of the answers"
                        value={length()}
                        onChange={(event) => setLength(Number(event.currentTarget.value))}
                      >
                        <For each={lengths}>{(item) => <option value={item.tokens}>{item.label}</option>}</For>
                      </select>
                      <button
                        type="button"
                        class="bk-chip"
                        data-quiet=""
                        aria-pressed={thinking()}
                        title="Thinking first gives better answers to hard questions, and slower replies"
                        onClick={() => setThinking((value) => !value)}
                      >
                        <Icon name="brain" size={14} />
                        {thinking() ? "Thinking: on" : "Thinking: off"}
                      </button>
                      <span class="bk-faint bk-arena-note">
                        The models answer one after another; each is loaded when its turn comes.
                      </span>
                      <button type="submit" class="bk-button" disabled={!ready()}>
                        Compare
                      </button>
                    </div>
                  </form>
                </Show>

                <Show when={(info()?.tally.length ?? 0) > 0}>
                  <section>
                    <h2 class="bk-section-title">
                      Your picks <span class="bk-faint">how often each model's answer was the one you liked best</span>
                    </h2>
                    <ul class="bk-arena-tally">
                      <For each={info()?.tally}>
                        {(entry) => (
                          <li>
                            <span class="bk-truncate">{entry.name}</span>
                            <span class="bk-arena-bar" aria-hidden="true">
                              <span
                                style={{ width: `${Math.round((entry.picked / Math.max(1, entry.shown)) * 100)}%` }}
                              />
                            </span>
                            <span class="bk-faint">
                              {entry.picked} of {entry.shown}
                            </span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>

                <Show when={(info()?.runs.length ?? 0) > 0}>
                  <section>
                    <h2 class="bk-section-title">Earlier comparisons</h2>
                    <ul class="bk-swarm-runs">
                      <For each={info()?.runs}>
                        {(item) => (
                          <li>
                            <button
                              type="button"
                              class="bk-arena-run"
                              onClick={() => navigate({ pane: "arena", id: item.id })}
                            >
                              <span
                                class="bk-dot"
                                data-status={
                                  item.status === "running" ? "running" : item.status === "done" ? "done" : "cancelled"
                                }
                              />
                              <span class="bk-truncate">{item.prompt}</span>
                              <span class="bk-faint bk-truncate">{item.models.join(" · ")}</span>
                              <span class="bk-faint">{shortDate(item.at)}</span>
                            </button>
                            <button
                              type="button"
                              class="bk-icon-button"
                              aria-label={`Delete the comparison ${item.prompt}`}
                              onClick={() => void remove(item.id)}
                            >
                              <Icon name="close" size={14} />
                            </button>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>
              </>
            }
          >
            {(current) => (
              <>
                <div class="bk-arena-question">
                  <p>{current().prompt}</p>
                  <div class="bk-arena-question-foot">
                    <span class="bk-faint">
                      {current().thinking ? "Thinking on" : "Thinking off"} · up to {current().maxTokens} tokens each
                    </span>
                    <button
                      type="button"
                      class="bk-button"
                      data-variant="quiet"
                      disabled={running()}
                      onClick={() => again(current())}
                    >
                      Ask again or change it
                    </button>
                  </div>
                </div>
                <div class="bk-arena-columns" style={{ "--bk-arena-count": current().answers.length }}>
                  <For each={current().answers}>
                    {(answer) => (
                      <article
                        class="bk-arena-answer"
                        data-picked={current().picked === answer.model ? "" : undefined}
                        aria-label={`Answer from ${answer.name}`}
                      >
                        <header>
                          <span class="bk-arena-name">
                            <span class="bk-dot" data-status={dot(answer.status)} />
                            <strong class="bk-truncate">{answer.name}</strong>
                          </span>
                          <Show when={answer.status === "done"} fallback={<small>{statusText[answer.status]}</small>}>
                            <small title="Speed, time to the first word (which includes loading the model), total time">
                              {[
                                speed(answer.tokensPerSecond),
                                answer.firstMs !== undefined ? `first word ${seconds(answer.firstMs)}` : undefined,
                                answer.seconds !== undefined ? `${answer.seconds} s` : undefined,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </small>
                          </Show>
                        </header>
                        <div class="bk-arena-body">
                          <Show when={answer.thinking && !answer.text}>
                            <p class="bk-arena-thinking">{answer.thinking?.slice(-600)}</p>
                          </Show>
                          <Show when={answer.text}>
                            <Markdown text={answer.text} />
                          </Show>
                          <Show when={answer.error}>
                            <p class="bk-arena-problem">{answer.error}</p>
                          </Show>
                          <Show when={!answer.text && !answer.thinking && !answer.error}>
                            <p class="bk-faint">
                              {answer.status === "stopped" ? "Stopped before it answered." : statusText[answer.status]}
                              <Show when={answer.status === "loading"}>…</Show>
                            </p>
                          </Show>
                        </div>
                        <footer>
                          <button
                            type="button"
                            class="bk-button"
                            data-variant={current().picked === answer.model ? undefined : "quiet"}
                            disabled={!answer.text}
                            aria-pressed={current().picked === answer.model}
                            onClick={() => void pick(current(), answer.model)}
                          >
                            <Icon name="star" size={13} />
                            {current().picked === answer.model ? "Your pick" : "Best answer"}
                          </button>
                          <Show when={answer.tokens}>
                            <small class="bk-faint">{answer.tokens} tokens</small>
                          </Show>
                        </footer>
                      </article>
                    )}
                  </For>
                </div>
              </>
            )}
          </Show>
        </div>
      </div>
    </>
  )
}
