// Knowledge, "Reference library": offline copies of Wikipedia and similar sites (ZIM files) that the user
// puts in a folder. Shows what is there, lets them look a title up, and reads the article as plain text.

import type { ReferenceArticle, ReferenceHit, ReferenceInfo } from "@bunker/hub/api"
import { Markdown } from "@bunker/session-ui/markdown"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { bytes, count, describeError, tildePath } from "@/lib/format"

export function ReferenceSection() {
  const hub = useHub()
  const [info, setInfo] = createSignal<ReferenceInfo>()
  const [problem, setProblem] = createSignal<string>()
  const [checking, setChecking] = createSignal(false)
  const [query, setQuery] = createSignal("")
  const [hits, setHits] = createSignal<readonly ReferenceHit[]>()
  const [article, setArticle] = createSignal<ReferenceArticle>()

  // While a file is being indexed the hub reports often; one request at a time is enough.
  const reading = { busy: false, again: false }
  function load() {
    if (reading.busy) {
      reading.again = true
      return
    }
    reading.busy = true
    void hub.api
      .get<ReferenceInfo>("/reference")
      .then(setInfo)
      .catch(() => undefined)
      .finally(() => {
        reading.busy = false
        if (!reading.again) return
        reading.again = false
        setTimeout(load, 500)
      })
  }
  load()
  hub.on((event) => {
    if (event.type === "reference.updated") load()
  })

  const ready = () => info()?.files.some((file) => file.status === "ready") ?? false
  const attempt = <T,>(work: Promise<T>, done: (value: T) => void) => {
    setProblem(undefined)
    void work.then(done, (cause: unknown) => setProblem(describeError(cause)))
  }

  function check() {
    setChecking(true)
    attempt(
      hub.api.post<ReferenceInfo>("/reference/scan").finally(() => setChecking(false)),
      setInfo,
    )
  }

  const waiting: { timer?: ReturnType<typeof setTimeout> } = {}
  onCleanup(() => clearTimeout(waiting.timer))
  function find(text: string) {
    setQuery(text)
    setArticle(undefined)
    clearTimeout(waiting.timer)
    if (!text.trim()) return setHits(undefined)
    waiting.timer = setTimeout(
      () =>
        attempt(hub.api.get<{ hits: ReferenceHit[] }>(`/reference/search?q=${encodeURIComponent(text)}`), (found) =>
          setHits(found.hits),
        ),
      180,
    )
  }

  const open = (hit: ReferenceHit) =>
    attempt(
      hub.api.get<ReferenceArticle>(
        `/reference/article?file=${encodeURIComponent(hit.file)}&path=${encodeURIComponent(hit.path)}`,
      ),
      setArticle,
    )

  return (
    <section>
      <div class="bk-know-title">
        <h2 class="bk-section-title">Reference library</h2>
        <span class="bk-grow" />
        <button type="button" class="bk-button" data-variant="quiet" disabled={checking()} onClick={check}>
          {checking() ? "Checking…" : "Check the folder"}
        </button>
      </div>
      <p class="bk-note">
        <span>
          Offline copies of Wikipedia and other reference sites, in the ZIM format that Kiwix publishes. Download a .zim
          file in your browser, put it in{" "}
          <code>{tildePath(info()?.folder ?? `${hub.status.home}/reference`, hub.status.userHome)}</code> and check the
          folder. Agents can then look facts up with no internet.
        </span>
      </p>
      <Show when={problem()}>
        <div class="bk-error" role="alert">
          <span>{problem()}</span>
        </div>
      </Show>
      <Show when={(info()?.files.length ?? 0) > 0}>
        <ul class="bk-auto-list">
          <For each={info()?.files}>
            {(file) => (
              <li class="bk-ref-file">
                <div>
                  <strong>{file.title}</strong>
                  <span class="bk-faint">
                    {[file.language, file.date, bytes(file.bytes), file.name].filter(Boolean).join(" · ")}
                  </span>
                </div>
                <span class="bk-ref-state" data-state={file.status}>
                  {file.status === "ready"
                    ? `${count(file.articles)} titles`
                    : file.status === "indexing"
                      ? `Reading titles… ${count(file.articles)}`
                      : (file.error ?? "Could not be read")}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={ready()}>
        <label class="bk-know-find bk-ref-find">
          <input
            type="search"
            placeholder="Look up a title"
            aria-label="Look up a title in the reference library"
            value={query()}
            onInput={(event) => find(event.currentTarget.value)}
          />
        </label>
        <Show
          when={article()}
          fallback={
            <Show when={hits()}>
              {(found) => (
                <Show when={found().length > 0} fallback={<p class="bk-note">No title starts like that.</p>}>
                  <ul class="bk-ref-hits">
                    <For each={found()}>
                      {(hit) => (
                        <li>
                          <button type="button" class="bk-ref-hit" onClick={() => open(hit)}>
                            {hit.title}
                          </button>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              )}
            </Show>
          }
        >
          {(current) => (
            <article class="bk-ref-article">
              <button type="button" class="bk-link" onClick={() => setArticle(undefined)}>
                Back to the titles
              </button>
              <Markdown text={current().text} />
            </article>
          )}
        </Show>
      </Show>
    </section>
  )
}
