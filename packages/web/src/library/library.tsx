// The Models pane: what is on disk, what is in memory, and how each model is set up to run.

import { createMemo, createSignal, For, Show } from "solid-js"
import type { ModelSettings } from "@/hub/client"
import { needNowBytes, useHub, type LocalModel } from "@/hub/store"
import { bytes, describeError, memory, speed, tokens } from "@/lib/format"
import { FitBadge } from "@/session/model-picker"
import { Icon } from "@/shell/icons"
import { Discover } from "./discover"
import { DownloadList } from "./downloads"

const contextSteps = [4096, 8192, 16384, 32768, 65536, 131072, 262144]

const roleLabel: Record<LocalModel["role"], string> = {
  chat: "Chat",
  embedding: "Embeddings",
  image: "Images",
  "speech-to-text": "Speech to text",
  "text-to-speech": "Text to speech",
  other: "Other",
}

const engineLabel: Record<LocalModel["engine"], string> = {
  omlx: "MLX",
  llamacpp: "llama.cpp",
  mflux: "MFLUX",
  fake: "Scripted",
  none: "No engine installed",
}

export function LibraryPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const [problem, setProblem] = createSignal<string>()
  const guard = (work: Promise<unknown>) => {
    setProblem(undefined)
    return work.catch((cause: unknown) => setProblem(describeError(cause)))
  }
  const installedBytes = createMemo(() => hub.models().reduce((total, model) => total + model.bytes, 0))
  const disk = () => hub.disk()
  const reserve = () => hub.status.reserveBytes
  const spare = () => Math.max(0, disk().freeBytes - reserve())
  const [tab, setTab] = createSignal<"installed" | "discover">("installed")
  const loadedBytes = () => {
    const current = hub.loaded()
    return current ? needNowBytes(current) : 0
  }
  const crowdedCount = () =>
    hub
      .models()
      .filter((model) => model.engine !== "none" && model.engine !== "mflux" && model.engine !== "fake")
      .filter((model) => needNowBytes(model) > hub.freeNowBytes()).length

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Models</h1>
      </header>
      <div class="bk-page">
        <div class="bk-page-inner">
          <section class="bk-stats" aria-label="This Mac">
            <div class="bk-stat">
              <span class="bk-stat-label">Memory for models</span>
              <span class="bk-stat-value">{memory(hub.status.modelBudgetBytes)}</span>
              <span class="bk-stat-note">
                of {memory(hub.status.system.memoryBytes, 0)} on this {hub.status.system.chip.replace(/^Apple /, "")}
              </span>
            </div>
            <div class="bk-stat">
              <span class="bk-stat-label">Models on disk</span>
              <span class="bk-stat-value">{bytes(installedBytes())}</span>
              <span class="bk-stat-note">{hub.models().length} installed</span>
            </div>
            <div class="bk-stat">
              <span class="bk-stat-label">Room for more</span>
              <span class="bk-stat-value">{bytes(spare())}</span>
              <span class="bk-stat-note">
                {bytes(disk().freeBytes)} free, {bytes(reserve(), 0)} kept in reserve
              </span>
            </div>
          </section>

          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <DownloadList guard={guard} />

          <div class="bk-tabs" role="tablist" aria-label="Models">
            <button type="button" role="tab" aria-selected={tab() === "installed"} onClick={() => setTab("installed")}>
              On this Mac
              <span class="bk-tab-count">{hub.models().length}</span>
            </button>
            <button type="button" role="tab" aria-selected={tab() === "discover"} onClick={() => setTab("discover")}>
              Discover
            </button>
          </div>

          <Show when={tab() === "installed"} fallback={<Discover guard={guard} />}>
            <section>
              <div class="bk-section-head">
                <h2>Installed</h2>
                <label class="bk-inline-field">
                  Free memory after
                  <select
                    value={String(hub.settings().idleUnloadMinutes)}
                    onChange={(event) =>
                      void guard(hub.updateEngines({ idleUnloadMinutes: Number(event.currentTarget.value) }))
                    }
                  >
                    <option value="5">5 minutes idle</option>
                    <option value="15">15 minutes idle</option>
                    <option value="60">1 hour idle</option>
                    <option value="0">Never</option>
                  </select>
                </label>
              </div>
              <Show when={crowdedCount() > 0}>
                <p class="bk-card-warn bk-gap">
                  <Icon name="warning" size={13} />
                  Other apps are using {memory(hub.sample().usedBytes - loadedBytes())} of this Mac's{" "}
                  {memory(hub.status.system.memoryBytes, 0)} right now. Larger models will run slower until some are closed.
                </p>
              </Show>
              <div class="bk-cards">
                <For
                  each={hub.models()}
                  fallback={
                    <div class="bk-empty">
                      <p>No models are installed yet.</p>
                      <button type="button" class="bk-button" onClick={() => setTab("discover")}>
                        <Icon name="download" size={14} /> Find a model
                      </button>
                    </div>
                  }
                >
                  {(model) => <ModelCard model={model} guard={guard} />}
                </For>
              </div>
            </section>
          </Show>
        </div>
      </div>
    </>
  )
}

function ModelCard(props: { model: LocalModel; guard: (work: Promise<unknown>) => Promise<unknown> }) {
  const hub = useHub()
  const [open, setOpen] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [confirming, setConfirming] = createSignal(false)
  const model = () => props.model
  const removable = () => model().engine !== "fake"
  const crowded = () =>
    runnable() && model().engine !== "fake" && !loaded() && needNowBytes(model()) > hub.freeNowBytes()
  const loaded = () => hub.engines()?.loaded?.id === model().id
  const loading = () => hub.engines()?.loading?.id === model().id
  const runnable = () => model().engine !== "none" && model().engine !== "mflux"
  const estimate = () => model().plan.estimate
  const share = (value: number) => `${Math.min(100, (value / model().plan.budgetBytes) * 100)}%`
  const contexts = () => contextSteps.filter((step) => step <= (model().contextMax ?? 32768))
  const changed = () => Object.keys(model().settings).some((key) => key !== "thinking")

  const run = (work: Promise<unknown>) => {
    setPending(true)
    void props.guard(work).finally(() => setPending(false))
  }
  const update = (patch: ModelSettings) => run(hub.updateModel(model().id, patch))

  return (
    <article class="bk-card" data-loaded={loaded() ? "" : undefined}>
      <div class="bk-card-main">
        <div class="bk-card-title">
          <h3>{model().name}</h3>
          <Show when={model().quant}>{(quant) => <span class="bk-chip-sub">{quant()}</span>}</Show>
          <Show when={loaded()}>
            <span class="bk-badge" data-tone="accent">
              In memory
            </span>
          </Show>
          <Show when={loading()}>
            <span class="bk-badge">
              <span class="bk-spinner" aria-hidden="true" /> Loading
            </span>
          </Show>
        </div>
        <p class="bk-card-sub">
          {model().repo} · {roleLabel[model().role]} · {engineLabel[model().engine]}
        </p>
        <div class="bk-card-facts">
          <span>{bytes(model().bytes)} on disk</span>
          <Show when={runnable()}>
            <span>{tokens(model().shape.contextTokens)} context</span>
            <span>
              {model().shape.slots} at once
            </span>
            <FitBadge model={model()} />
          </Show>
          <Show when={crowded()}>
            <span class="bk-badge" data-fit="tight" title="Other apps hold most of the memory right now">
              <Icon name="warning" size={12} /> Slower right now
            </span>
          </Show>
          <Show when={model().purpose === "browser"}>
            <span class="bk-badge" title="Trained to operate web pages from screenshots. Used by the Browser pane.">
              <Icon name="globe" size={12} /> Browser agent
            </span>
          </Show>
          <Show when={model().vision}>
            <span class="bk-badge">Sees images</span>
          </Show>
          <Show when={model().tools}>
            <span class="bk-badge">Uses tools</span>
          </Show>
          <Show when={speed(model().speed?.tokensPerSecond)}>
            {(value) => (
              <span class="bk-badge" title="Speed of the last reply on this Mac">
                <Icon name="bolt" size={12} /> {value()}
              </span>
            )}
          </Show>
        </div>
      </div>
      <div class="bk-card-actions">
        <Show when={runnable()}>
          <Show
            when={loaded()}
            fallback={
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={pending() || loading()}
                onClick={() => run(hub.api.engines.load(model().id))}
              >
                <Icon name="play" size={14} /> Load
              </button>
            }
          >
            <button type="button" class="bk-button" data-variant="quiet" disabled={pending()} onClick={() => run(hub.api.engines.unload())}>
              <Icon name="eject" size={14} /> Unload
            </button>
          </Show>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            aria-expanded={open()}
            onClick={() => setOpen((value) => !value)}
          >
            Tune
            <Icon name="chevron" size={12} classList={{ "bk-flip": open() }} />
          </button>
        </Show>
        <Show when={removable()}>
          <button
            type="button"
            class="bk-icon-button"
            aria-label={`Delete ${model().name}`}
            title="Delete from this Mac"
            disabled={pending()}
            onClick={() => setConfirming(true)}
          >
            <Icon name="trash" size={15} />
          </button>
        </Show>
      </div>

      <Show when={confirming()}>
        <div class="bk-confirm" role="alertdialog" aria-label={`Delete ${model().name}`}>
          <span>
            Delete <strong>{model().name}</strong> and free {bytes(model().bytes)}? You can download it again later.
          </span>
          <span class="bk-confirm-actions">
            <button type="button" class="bk-button" data-variant="quiet" onClick={() => setConfirming(false)}>
              Keep
            </button>
            <button
              type="button"
              class="bk-button"
              data-variant="danger"
              disabled={pending()}
              onClick={() => {
                setConfirming(false)
                run(hub.api.library.remove(model().installedID))
              }}
            >
              <Icon name="trash" size={14} /> Delete
            </button>
          </span>
        </div>
      </Show>

      <Show when={open()}>
        <div class="bk-tune">
          <div class="bk-plan">
            <div class="bk-plan-head">
              <span>
                Needs about <strong>{memory(estimate().totalBytes)}</strong> of {memory(model().plan.budgetBytes)}
              </span>
              <FitBadge model={model()} />
            </div>
            <div class="bk-plan-bar" role="img" aria-label="Memory estimate">
              <span data-part="weights" style={{ width: share(estimate().weightsBytes) }} />
              <span data-part="context" style={{ width: share(estimate().contextBytes) }} />
              <span data-part="overhead" style={{ width: share(estimate().overheadBytes) }} />
            </div>
            <div class="bk-plan-legend">
              <span data-part="weights">Weights {memory(estimate().weightsBytes)}</span>
              <span data-part="context">Context {memory(estimate().contextBytes)}</span>
              <span data-part="overhead">Engine {memory(estimate().overheadBytes)}</span>
            </div>
          </div>

          <div class="bk-tune-grid">
            <label class="bk-field">
              <span>Context length</span>
              <select
                value={String(model().shape.contextTokens)}
                disabled={pending()}
                onChange={(event) => update({ contextTokens: Number(event.currentTarget.value) })}
              >
                <For each={contexts()}>{(step) => <option value={String(step)}>{tokens(step)} tokens</option>}</For>
              </select>
              <small class="bk-field-help">How much conversation and file content fits. Longer uses more memory.</small>
            </label>
            <label class="bk-field">
              <span>Requests at once</span>
              <select
                value={String(model().shape.slots)}
                disabled={pending()}
                onChange={(event) => update({ slots: Number(event.currentTarget.value) })}
              >
                <For each={[1, 2, 3, 4, 6, 8]}>{(count) => <option value={String(count)}>{count}</option>}</For>
              </select>
              <small class="bk-field-help">Parallel agents for swarms. Each one needs its own context memory.</small>
            </label>
            <label class="bk-field">
              <span>Context memory precision</span>
              <select
                value={String(model().shape.cacheBits)}
                disabled={pending()}
                onChange={(event) => update({ cacheBits: Number(event.currentTarget.value) as 16 | 8 | 4 })}
              >
                <option value="16">16-bit, exact</option>
                <option value="8">8-bit, half the memory</option>
                <option value="4">4-bit, a quarter, lower quality</option>
              </select>
              <small class="bk-field-help">Compresses what the model remembers of the conversation.</small>
            </label>
            <Show when={model().reasoning}>
              <label class="bk-field">
                <span>Thinking before answering</span>
                <select
                  value={model().settings.thinking ?? "auto"}
                  disabled={pending()}
                  onChange={(event) => update({ thinking: event.currentTarget.value as "auto" | "on" | "off" })}
                >
                  <option value="auto">Automatic: off in Chat, on in Work and Code</option>
                  <option value="on">Always</option>
                  <option value="off">Never, fastest</option>
                </select>
                <small class="bk-field-help">Thinking improves hard answers and slows every reply.</small>
              </label>
            </Show>
          </div>
          <div class="bk-tune-foot">
            <span class="bk-faint">
              {loaded() ? "Changes apply the next time this model loads." : "Changes apply on the next message."}
            </span>
            <Show when={changed()}>
              <button
                type="button"
                class="bk-button"
                data-variant="quiet"
                disabled={pending()}
                onClick={() => run(hub.api.models.reset(model().id).then(() => hub.refresh.models()))}
              >
                <Icon name="refresh" size={14} /> Use recommended
              </button>
            </Show>
          </div>
        </div>
      </Show>
    </article>
  )
}
