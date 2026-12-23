// Images: describe a picture and get it, or hand over pictures and say what to change. Everything is made on
// this Mac by the image model; the chat model steps out of memory while it works.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import type { ImageJob, ImageModel, ImageRecord, ImagesInfo } from "@/hub/client"
import { useHub } from "@/hub/store"
import { describeError, shortDate } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"

type Reference = { readonly path: string; readonly url: string; readonly name: string }

const active = (job: ImageJob) => job.status === "queued" || job.status === "loading" || job.status === "running"

const duration = (totalSeconds: number) => {
  const whole = Math.round(totalSeconds)
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`
}

const starters = [
  "A lighthouse on a cliff at dawn, oil painting",
  "A cosy reading nook with plants and warm light, photograph",
  "A paper-cut illustration of a fox in a snowy forest",
  "A clean product photo of a ceramic mug on a wooden table",
]

/**
 * A picture from the gallery, fetched through the signed-in connection and shown from memory. The object URL
 * lives as long as the element does.
 */
function Picture(props: { id: string; size: "thumb" | "file"; alt: string; class?: string }) {
  const hub = useHub()
  const [url, setUrl] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  createEffect(
    on(
      () => [props.id, props.size] as const,
      ([id, size]) => {
        setFailed(false)
        void hub.api.images
          .picture(id, size)
          .then((blob) => {
            const next = URL.createObjectURL(blob)
            const previous = url()
            setUrl(next)
            if (previous) URL.revokeObjectURL(previous)
          })
          .catch(() => setFailed(true))
      },
    ),
  )
  onCleanup(() => {
    const current = url()
    if (current) URL.revokeObjectURL(current)
  })
  return (
    <Show
      when={url()}
      fallback={<div class={`bk-picture-wait ${props.class ?? ""}`}>{failed() ? "Not found" : ""}</div>}
    >
      {(source) => <img class={props.class} src={source()} alt={props.alt} draggable={false} />}
    </Show>
  )
}

export function ImagesPane(props: { onToggleSidebar: () => void }) {
  const hub = useHub()
  const api = hub.api.images
  const [info, setInfo] = createSignal<ImagesInfo>()
  const [gallery, setGallery] = createSignal<ImageRecord[]>([])
  const [jobs, setJobs] = createSignal<ImageJob[]>([])
  const [problem, setProblem] = createSignal<string>()
  const [prompt, setPrompt] = createSignal("")
  const [chosenSize, setSize] = createSignal<string>()
  const size = () => chosenSize() ?? info()?.defaultPreset ?? "small"
  const [steps, setSteps] = createSignal("")
  const [seed, setSeed] = createSignal("")
  const [chosen, setChosen] = createSignal<string>()
  const [references, setReferences] = createSignal<Reference[]>([])
  // The gallery picture an edit starts from, and the one open in the large view.
  const [from, setFrom] = createSignal<ImageRecord>()
  const [open, setOpen] = createSignal<ImageRecord>()
  const [sending, setSending] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  let fileInput: HTMLInputElement | undefined
  let promptBox: HTMLTextAreaElement | undefined

  const guard = <Result,>(work: Promise<Result>) => {
    setProblem(undefined)
    return work.catch((cause: unknown) => {
      setProblem(describeError(cause))
      return undefined
    })
  }

  async function refresh() {
    const [next, pictures] = await Promise.all([api.info(), api.gallery()])
    setInfo(next)
    setJobs([...next.jobs])
    setGallery(pictures)
  }
  onMount(() => void guard(refresh()))

  hub.on((event) => {
    if (event.type === "models.updated") void guard(refresh())
    if (event.type !== "images.updated") return
    const update = event.event
    if (update.type === "state") setInfo((current) => (current ? { ...current, state: update.state } : current))
    if (update.type === "gallery") void api.gallery().then(setGallery, () => undefined)
    if (update.type === "job")
      setJobs((current) =>
        current.some((job) => job.id === update.job.id)
          ? current.map((job) => (job.id === update.job.id ? update.job : job))
          : [...current, update.job],
      )
  })

  // A clock for the running job's elapsed time, only while something is running.
  const ticking = setInterval(() => {
    if (jobs().some(active)) setNow(Date.now())
  }, 1000)
  onCleanup(() => clearInterval(ticking))
  onCleanup(() => references().forEach((reference) => URL.revokeObjectURL(reference.url)))

  const usable = createMemo(() =>
    (info()?.models ?? []).filter((model) => model.supported && !model.capabilities.upscale),
  )
  const model = createMemo<ImageModel | undefined>(() => usable().find((item) => item.id === chosen()) ?? usable()[0])
  const upscaler = createMemo(() => (info()?.models ?? []).some((item) => item.supported && item.capabilities.upscale))
  const editing = () => references().length > 0 || from() !== undefined
  const maxReferences = () => model()?.capabilities.references ?? 0
  const referenceCount = () => references().length + (from() ? 1 : 0)
  const working = createMemo(() => jobs().filter(active))
  const failures = createMemo(() => jobs().filter((job) => job.status === "failed"))
  const preset = () => info()?.presets.find((item) => item.id === size())

  async function addPictures(files: FileList | null) {
    const room = Math.max(0, maxReferences() - referenceCount())
    const picked = [...(files ?? [])].slice(0, room)
    const added = await Promise.all(
      picked.map(async (file) => {
        const sent = await guard(api.reference(file))
        return sent ? [{ path: sent.path, url: URL.createObjectURL(file), name: file.name }] : []
      }),
    )
    setReferences((current) => [...current, ...added.flat()])
    if (fileInput) fileInput.value = ""
  }

  function removeReference(reference: Reference) {
    URL.revokeObjectURL(reference.url)
    setReferences((current) => current.filter((item) => item.path !== reference.path))
  }

  async function submit() {
    const text = prompt().trim()
    const current = model()
    if (!text || !current || sending()) return
    setSending(true)
    const wantedSteps = Number.parseInt(steps(), 10)
    const wantedSeed = Number.parseInt(seed(), 10)
    const shared = {
      prompt: text,
      model: current.id,
      ...(Number.isFinite(wantedSteps) ? { steps: wantedSteps } : {}),
      ...(Number.isFinite(wantedSeed) ? { seed: wantedSeed } : {}),
    }
    const size = preset()
    const job = await guard(
      editing()
        ? // An edit keeps the size of the picture it starts from.
          api.edit({ ...shared, from: from()?.id, references: references().map((reference) => reference.path) })
        : api.generate({ ...shared, ...(size ? { width: size.width, height: size.height } : {}) }),
    )
    setSending(false)
    if (!job) return
    setJobs((current) => (current.some((item) => item.id === job.id) ? current : [...current, job]))
  }

  function editThis(record: ImageRecord) {
    setFrom(record)
    setOpen(undefined)
    setPrompt("")
    promptBox?.focus()
  }

  function reuse(record: ImageRecord) {
    setPrompt(record.prompt)
    setSeed(String(record.seed))
    setSteps(String(record.steps))
    setOpen(undefined)
    promptBox?.focus()
  }

  async function download(record: ImageRecord) {
    const blob = await guard(api.picture(record.id, "file"))
    if (!blob) return
    const link = document.createElement("a")
    link.href = URL.createObjectURL(blob)
    link.download = `bunker-${record.id}.png`
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000)
  }

  async function remove(record: ImageRecord) {
    const done = await guard(api.remove(record.id))
    if (!done) return
    setOpen(undefined)
    if (from()?.id === record.id) setFrom(undefined)
    setGallery((current) => current.filter((item) => item.id !== record.id))
  }

  const progress = (job: ImageJob) => {
    if (job.status === "queued") return "Waiting its turn"
    if (job.status === "loading") return "Loading the image model"
    if (job.step === 0) return "Starting"
    return `Step ${job.step} of ${job.steps}`
  }

  const statusLabel = () => {
    const state = info()?.state
    if (!state) return ""
    if (state.status === "busy") return "Working"
    if (state.status === "idle") return "Image model in memory"
    return ""
  }

  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">Images</h1>
        <Show when={statusLabel()}>
          <span class="bk-header-note">{statusLabel()}</span>
        </Show>
        <Show when={info()?.state.status === "idle"}>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            title="Unload the image model now, so the chat model can load at once"
            onClick={() => void guard(api.release())}
          >
            Free the memory
          </button>
        </Show>
      </header>

      <div class="bk-page">
        <div class="bk-page-inner bk-images">
          <Show when={problem()}>
            <div class="bk-error" role="alert">
              <span>{problem()}</span>
              <button type="button" class="bk-icon-button" aria-label="Dismiss" onClick={() => setProblem(undefined)}>
                <Icon name="close" size={14} />
              </button>
            </div>
          </Show>

          <Show when={info() && !info()?.ready}>
            <div class="bk-empty">
              <div class="bk-empty-icon">
                <Icon name="images" size={22} />
              </div>
              <h2>The image engine is not installed</h2>
              <p>Bunker makes pictures with mflux, which was not found in its tools folder.</p>
            </div>
          </Show>

          <Show when={info()?.ready && usable().length === 0}>
            <div class="bk-empty">
              <div class="bk-empty-icon">
                <Icon name="images" size={22} />
              </div>
              <h2>No image model yet</h2>
              <p>
                FLUX 3 Image Klein makes pictures from a description and edits pictures you give it. It is a 5.3 GB
                download.
              </p>
              <button type="button" class="bk-button" onClick={() => navigate({ pane: "library" })}>
                Get it in Models
              </button>
            </div>
          </Show>

          <Show when={info()?.ready && model()}>
            <form
              class="bk-image-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submit()
              }}
            >
              <Show when={editing()}>
                <div class="bk-image-refs">
                  <Show when={from()}>
                    {(record) => (
                      <div class="bk-image-ref" title="The picture this edit starts from">
                        <Picture id={record().id} size="thumb" alt="Picture being edited" />
                        <button type="button" aria-label="Stop editing this picture" onClick={() => setFrom(undefined)}>
                          <Icon name="close" size={12} />
                        </button>
                      </div>
                    )}
                  </Show>
                  <For each={references()}>
                    {(reference) => (
                      <div class="bk-image-ref" title={reference.name}>
                        <img src={reference.url} alt={reference.name} />
                        <button
                          type="button"
                          aria-label={`Remove ${reference.name}`}
                          onClick={() => removeReference(reference)}
                        >
                          <Icon name="close" size={12} />
                        </button>
                      </div>
                    )}
                  </For>
                </div>
              </Show>
              <textarea
                ref={promptBox}
                class="bk-image-prompt"
                rows={3}
                placeholder={editing() ? "Say what to change in the picture" : "Describe the picture you want"}
                value={prompt()}
                onInput={(event) => setPrompt(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
                  event.preventDefault()
                  void submit()
                }}
              />
              <div class="bk-image-options">
                <Show when={!editing()}>
                  <div class="bk-seg" role="radiogroup" aria-label="Size">
                    <For each={info()?.presets ?? []}>
                      {(item) => (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={size() === item.id}
                          title={`${item.width} × ${item.height}. ${item.note}`}
                          onClick={() => setSize(item.id)}
                        >
                          {item.label}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                <label class="bk-image-number" title="More steps are slower and usually a little cleaner">
                  <span>Steps</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={info()?.limits.minSteps}
                    max={info()?.limits.maxSteps}
                    placeholder={String(model()?.defaults.steps ?? "")}
                    value={steps()}
                    onInput={(event) => setSteps(event.currentTarget.value)}
                  />
                </label>
                <label
                  class="bk-image-number"
                  title="The same seed and words give the same picture. Empty picks one at random."
                >
                  <span>Seed</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={0}
                    placeholder="random"
                    value={seed()}
                    onInput={(event) => setSeed(event.currentTarget.value)}
                  />
                </label>
                <Show when={usable().length > 1}>
                  <select
                    class="bk-select"
                    value={model()?.id}
                    onChange={(event) => setChosen(event.currentTarget.value)}
                  >
                    <For each={usable()}>{(item) => <option value={item.id}>{item.label}</option>}</For>
                  </select>
                </Show>
                <span class="bk-image-spacer" />
                <Show when={maxReferences() > 0}>
                  <input
                    ref={fileInput}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    multiple
                    hidden
                    onChange={(event) => void addPictures(event.currentTarget.files)}
                  />
                  <button
                    type="button"
                    class="bk-button"
                    data-variant="quiet"
                    disabled={referenceCount() >= maxReferences()}
                    title={`Give up to ${maxReferences()} pictures to edit or combine`}
                    onClick={() => fileInput?.click()}
                  >
                    <Icon name="attach" size={14} />
                    Add a picture
                  </button>
                </Show>
                <button type="submit" class="bk-button" disabled={!prompt().trim() || sending()}>
                  {editing() ? "Edit" : "Generate"}
                </button>
              </div>
              <p class="bk-image-note">
                {model()?.label}
                <Show when={!editing() && preset()}>
                  {(item) => (
                    <>
                      {" · "}
                      {item().width} × {item().height}
                    </>
                  )}
                </Show>
                {" · "}Making a picture moves the chat model out of memory; it loads again with your next message.
                <Show when={editing()}>
                  {" "}
                  An edit takes about two minutes and needs more memory than a new picture, so other apps may slow down
                  while it runs.
                </Show>
              </p>
            </form>

            <Show when={working().length > 0 || failures().length > 0}>
              <ul class="bk-image-jobs" aria-label="Pictures being made">
                <For each={working()}>
                  {(job) => (
                    <li class="bk-image-job">
                      <div class="bk-image-job-text">
                        <strong class="bk-truncate">{job.input.prompt}</strong>
                        <span>
                          {progress(job)}
                          <Show when={job.startedAt}>{(started) => ` · ${duration((now() - started()) / 1000)}`}</Show>
                        </span>
                      </div>
                      <div class="bk-progress" data-waiting={job.status !== "running" ? "" : undefined}>
                        <span style={{ width: `${job.steps ? Math.round((job.step / job.steps) * 100) : 0}%` }} />
                      </div>
                      <button
                        type="button"
                        class="bk-button"
                        data-variant="quiet"
                        onClick={() => void guard(api.cancel(job.id))}
                      >
                        Cancel
                      </button>
                    </li>
                  )}
                </For>
                <For each={failures()}>
                  {(job) => (
                    <li class="bk-image-job" data-failed="">
                      <div class="bk-image-job-text">
                        <strong class="bk-truncate">{job.input.prompt}</strong>
                        <span>{job.error ?? "It could not be made."}</span>
                      </div>
                      <button
                        type="button"
                        class="bk-icon-button"
                        aria-label="Dismiss"
                        onClick={() => setJobs((current) => current.filter((item) => item.id !== job.id))}
                      >
                        <Icon name="close" size={14} />
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>

          <Show
            when={gallery().length > 0}
            fallback={
              <Show when={info()?.ready && model() && working().length === 0}>
                <div class="bk-starters bk-image-starters">
                  <For each={starters}>
                    {(text) => (
                      <button type="button" class="bk-starter" onClick={() => (setPrompt(text), promptBox?.focus())}>
                        {text}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            }
          >
            <section aria-labelledby="images-gallery">
              <h2 id="images-gallery" class="bk-section-title">
                Your pictures <span class="bk-faint">{gallery().length}</span>
              </h2>
              <div class="bk-gallery">
                <For each={gallery()}>
                  {(record) => (
                    <button type="button" class="bk-tile" title={record.prompt} onClick={() => setOpen(record)}>
                      <Picture id={record.id} size="thumb" alt={record.prompt} />
                      <span class="bk-tile-caption bk-truncate">{record.prompt}</span>
                    </button>
                  )}
                </For>
              </div>
            </section>
          </Show>
        </div>
      </div>

      <Show when={open()}>
        {(record) => (
          <div
            class="bk-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="Picture"
            onClick={(event) => event.target === event.currentTarget && setOpen(undefined)}
            onKeyDown={(event) => event.key === "Escape" && setOpen(undefined)}
            tabIndex={-1}
            ref={(element) => queueMicrotask(() => element.focus())}
          >
            <div class="bk-lightbox-inner">
              <div class="bk-lightbox-picture">
                <Picture id={record().id} size="file" alt={record().prompt} />
              </div>
              <aside class="bk-lightbox-side">
                <p class="bk-lightbox-prompt">{record().prompt}</p>
                <dl class="bk-facts">
                  <dt>Size</dt>
                  <dd>
                    {record().width} × {record().height}
                  </dd>
                  <dt>Steps</dt>
                  <dd>{record().steps}</dd>
                  <dt>Seed</dt>
                  <dd>{record().seed}</dd>
                  <dt>Took</dt>
                  <dd>{duration(record().seconds)}</dd>
                  <dt>Made</dt>
                  <dd>{shortDate(record().created)}</dd>
                  <dt>Model</dt>
                  <dd class="bk-truncate" title={record().model}>
                    {info()?.models.find((item) => item.id === record().model)?.label ?? record().variant}
                  </dd>
                </dl>
                <div class="bk-lightbox-actions">
                  <Show when={maxReferences() > 0}>
                    <button type="button" class="bk-button" onClick={() => editThis(record())}>
                      Edit this
                    </button>
                  </Show>
                  <button type="button" class="bk-button" data-variant="quiet" onClick={() => reuse(record())}>
                    Use these settings
                  </button>
                  <Show when={upscaler()}>
                    <button
                      type="button"
                      class="bk-button"
                      data-variant="quiet"
                      onClick={() => (void guard(api.upscale(record().id)), setOpen(undefined))}
                    >
                      Make larger
                    </button>
                  </Show>
                  <button type="button" class="bk-button" data-variant="quiet" onClick={() => void download(record())}>
                    Download
                  </button>
                  <button type="button" class="bk-button" data-variant="danger" onClick={() => void remove(record())}>
                    Delete
                  </button>
                </div>
              </aside>
              <button
                type="button"
                class="bk-icon-button bk-lightbox-close"
                aria-label="Close"
                onClick={() => setOpen(undefined)}
              >
                <Icon name="close" />
              </button>
            </div>
          </div>
        )}
      </Show>
    </>
  )
}
