// Discover: a starting set picked for this Mac, and a search of Hugging Face with every quantization
// of a model shown with its size and whether it fits in this Mac's memory.

import { createMemo, createResource, createSignal, For, Match, Show, Switch } from "solid-js"
import type { CatalogEntry, RemoteRepo, RemoteVariant, SearchResult } from "@/hub/client"
import { useHub } from "@/hub/store"
import { ago, bytes, count, describeError, memory, tokens } from "@/lib/format"
import { fitLabel } from "@/session/model-picker"
import { Icon } from "@/shell/icons"

type Guard = (work: Promise<unknown>) => Promise<unknown>

const formatLabel: Record<string, string> = { mlx: "MLX", gguf: "GGUF", mflux: "MFLUX", other: "Other" }

export function Discover(props: { guard: Guard }) {
  const hub = useHub()
  const [text, setText] = createSignal("")
  const [query, setQuery] = createSignal("")
  const [format, setFormat] = createSignal<"all" | "mlx" | "gguf">("all")
  const [sort, setSort] = createSignal<"downloads" | "recent">("downloads")
  const [open, setOpen] = createSignal<string>()
  const [catalog] = createResource(
    () => hub.models().length,
    () => hub.api.library.catalog(),
  )
  const [results] = createResource(
    () => (query() ? { query: query(), format: format(), sort: sort() } : undefined),
    (input) => hub.api.library.search(input),
  )
  const toggle = (id: string) => setOpen((current) => (current === id ? undefined : id))

  return (
    <>
      <Show when={hub.offline()}>
        <div class="bk-note" role="status">
          <Icon name="info" size={14} />
          <span>The offline lock is on, so searching and downloading are switched off. Turn it off in Settings.</span>
        </div>
      </Show>

      <section>
        <div class="bk-section-head">
          <h2>Picked for this Mac</h2>
          <span class="bk-faint">One model per job, sized for {memory(hub.status.system.memoryBytes, 0)}</span>
        </div>
        <div class="bk-cards">
          <For each={catalog() ?? []}>
            {(entry) => (
              <CatalogCard
                entry={entry}
                open={open() === `pick:${entry.repo}`}
                onToggle={() => toggle(`pick:${entry.repo}`)}
                guard={props.guard}
              />
            )}
          </For>
        </div>
      </section>

      <section>
        <div class="bk-section-head">
          <h2>Search Hugging Face</h2>
        </div>
        <form
          class="bk-search-row"
          onSubmit={(event) => {
            event.preventDefault()
            setQuery(text().trim())
          }}
        >
          <label class="bk-search bk-search-large">
            <Icon name="search" size={14} />
            <input
              type="search"
              placeholder="Model name, for example qwen3.5 or gemma"
              value={text()}
              disabled={hub.offline()}
              onInput={(event) => setText(event.currentTarget.value)}
            />
          </label>
          <select
            aria-label="Format"
            value={format()}
            onChange={(event) => setFormat(event.currentTarget.value as "all")}
          >
            <option value="all">MLX and GGUF</option>
            <option value="mlx">MLX only</option>
            <option value="gguf">GGUF only</option>
          </select>
          <select aria-label="Sort" value={sort()} onChange={(event) => setSort(event.currentTarget.value as "recent")}>
            <option value="downloads">Most downloaded</option>
            <option value="recent">Newest</option>
          </select>
          <button type="submit" class="bk-button" disabled={hub.offline() || !text().trim()}>
            Search
          </button>
        </form>
        <Switch>
          <Match when={results.loading}>
            <p class="bk-faint bk-pad">
              <span class="bk-spinner" aria-hidden="true" /> Searching
            </p>
          </Match>
          <Match when={results.error}>
            <p class="bk-error" role="alert">
              {describeError(results.error)}
            </p>
          </Match>
          <Match when={query() && results()?.length === 0}>
            <p class="bk-faint bk-pad">Nothing matched "{query()}" in MLX or GGUF format.</p>
          </Match>
          <Match when={results()}>
            <div class="bk-cards bk-results">
              <For each={results()}>
                {(result) => (
                  <ResultCard
                    result={result}
                    open={open() === result.id}
                    onToggle={() => toggle(result.id)}
                    guard={props.guard}
                  />
                )}
              </For>
            </div>
          </Match>
        </Switch>
      </section>
    </>
  )
}

function CatalogCard(props: { entry: CatalogEntry; open: boolean; onToggle: () => void; guard: Guard }) {
  return (
    <article class="bk-card" data-open={props.open ? "" : undefined}>
      <div class="bk-card-main">
        <div class="bk-card-title">
          <span class="bk-badge" data-tone="tier">
            {props.entry.tier}
          </span>
          <h3>{props.entry.title}</h3>
          <Show when={props.entry.installed}>
            <span class="bk-badge" data-tone="accent">
              <Icon name="check" size={12} /> Installed
            </span>
          </Show>
        </div>
        <p class="bk-card-sub">{props.entry.why}</p>
        <div class="bk-card-facts">
          <span>{props.entry.repo}</span>
          <span>about {bytes(props.entry.approxBytes)}</span>
        </div>
      </div>
      <div class="bk-card-actions">
        <button
          type="button"
          class="bk-button"
          data-variant="quiet"
          aria-expanded={props.open}
          onClick={props.onToggle}
        >
          {props.entry.installed ? "Details" : "Get"}
          <Icon name="chevron" size={12} classList={{ "bk-flip": props.open }} />
        </button>
      </div>
      <Show when={props.open}>
        <RepoDetail repo={props.entry.repo} prefer={props.entry.variant} guard={props.guard} />
      </Show>
    </article>
  )
}

function ResultCard(props: { result: SearchResult; open: boolean; onToggle: () => void; guard: Guard }) {
  const name = () => props.result.id.split("/").at(-1) ?? props.result.id
  return (
    <article class="bk-card" data-open={props.open ? "" : undefined}>
      <div class="bk-card-main">
        <div class="bk-card-title">
          <h3>{name()}</h3>
          <span class="bk-chip-sub">{formatLabel[props.result.format] ?? props.result.format}</span>
          <Show when={props.result.installed}>
            <span class="bk-badge" data-tone="accent">
              <Icon name="check" size={12} /> Installed
            </span>
          </Show>
          <Show when={props.result.gated}>
            <span class="bk-badge" data-fit="tight">
              Needs a licence
            </span>
          </Show>
        </div>
        <div class="bk-card-facts">
          <span
            title={
              props.result.known
                ? "A model author or conversion group Bunker recognises"
                : "Bunker does not know this publisher"
            }
          >
            <Show when={props.result.known} fallback={<Icon name="warning" size={12} />}>
              <Icon name="check" size={12} />
            </Show>{" "}
            {props.result.author}
          </span>
          <span>{count(props.result.downloads)} downloads</span>
          <span>updated {ago(props.result.lastModified)}</span>
        </div>
      </div>
      <div class="bk-card-actions">
        <button
          type="button"
          class="bk-button"
          data-variant="quiet"
          aria-expanded={props.open}
          onClick={props.onToggle}
        >
          Sizes
          <Icon name="chevron" size={12} classList={{ "bk-flip": props.open }} />
        </button>
      </div>
      <Show when={props.open}>
        <RepoDetail repo={props.result.id} guard={props.guard} />
      </Show>
    </article>
  )
}

/** Every downloadable form of one repository, smallest first, with the best fit for this Mac marked. */
function RepoDetail(props: { repo: string; prefer?: string; guard: Guard }) {
  const hub = useHub()
  const [info, { refetch }] = createResource(
    () => props.repo,
    (repo) => hub.api.library.repo(repo),
  )
  const [all, setAll] = createSignal(false)
  // The largest variant that still fits is the best quality this Mac can run comfortably.
  const best = createMemo(() => {
    const list = info()?.variants ?? []
    const named = list.find((variant) => variant.id === props.prefer)
    if (named) return named.id
    const fourBit = list.find((variant) => variant.fit === "fits" && /^(Q4_K_M|4bit)$/i.test(variant.quant ?? ""))
    return (fourBit ?? list.findLast((variant) => variant.fit === "fits"))?.id
  })
  const shown = createMemo(() => {
    const list = info()?.variants ?? []
    if (all() || list.length <= 6) return list
    // The common picks, plus whatever is recommended or already here.
    return list.filter(
      (variant) =>
        variant.id === best() ||
        variant.installed ||
        variant.downloadID !== undefined ||
        /^(Q3_K_M|Q4_K_M|Q5_K_M|Q6_K|Q8_0)$/i.test(variant.quant ?? ""),
    )
  })
  hub.on((event) => {
    if (event.type === "models.updated") void refetch()
  })

  return (
    <div class="bk-tune">
      <Switch>
        <Match when={info.loading && !info()}>
          <p class="bk-faint">
            <span class="bk-spinner" aria-hidden="true" /> Reading the file list
          </p>
        </Match>
        <Match when={info.error}>
          <p class="bk-error" role="alert">
            {describeError(info.error)}
          </p>
        </Match>
        <Match when={info()} keyed>
          {(repo: RemoteRepo) => (
            <>
              <div class="bk-repo-meta">
                <span>{repo.id}</span>
                <Show when={repo.license}>{(license) => <span>Licence: {license()}</span>}</Show>
                <Show when={!repo.known}>
                  <span class="bk-warn">
                    <Icon name="warning" size={12} /> Unknown publisher. Download only if you trust it.
                  </span>
                </Show>
                <Show when={repo.gated}>
                  <span class="bk-warn">
                    <Icon name="warning" size={12} /> Needs a licence accepted on Hugging Face, so Bunker cannot fetch
                    it.
                  </span>
                </Show>
              </div>
              <Show
                when={repo.variants.length > 0}
                fallback={<p class="bk-faint">No MLX or GGUF files in this repository.</p>}
              >
                <ul class="bk-variants">
                  <For each={shown()}>
                    {(variant) => (
                      <VariantRow
                        repo={repo}
                        variant={variant}
                        best={variant.id === best()}
                        guard={props.guard}
                        onStarted={refetch}
                      />
                    )}
                  </For>
                </ul>
                <Show when={repo.variants.length > shown().length || all()}>
                  <button type="button" class="bk-link" onClick={() => setAll((value) => !value)}>
                    {all() ? "Show the common sizes" : `Show all ${repo.variants.length} sizes`}
                  </button>
                </Show>
              </Show>
            </>
          )}
        </Match>
      </Switch>
    </div>
  )
}

function VariantRow(props: {
  repo: RemoteRepo
  variant: RemoteVariant
  best: boolean
  guard: Guard
  onStarted: () => void
}) {
  const hub = useHub()
  const [busy, setBusy] = createSignal(false)
  const variant = () => props.variant
  const download = () => hub.downloads().find((item) => item.id === variant().downloadID)
  const spare = () => hub.disk().freeBytes - hub.status.reserveBytes
  const noRoom = () => variant().bytes > spare()
  const vision = () => variant().companions.filter((file) => /mmproj/i.test(file.path))
  const start = () => {
    setBusy(true)
    // A GGUF model sees images only with its projector file, so take the smallest one along.
    const projector = vision().toSorted((a, b) => a.bytes - b.bytes)[0]
    void props
      .guard(
        hub.api.library.downloads
          .start({ repo: props.repo.id, variant: variant().id, companions: projector ? [projector.path] : [] })
          .then(props.onStarted),
      )
      .finally(() => setBusy(false))
  }

  return (
    <li class="bk-variant" data-best={props.best ? "" : undefined}>
      <div class="bk-variant-name">
        <strong>{variant().label}</strong>
        <Show when={props.best}>
          <span class="bk-badge" data-tone="accent">
            Best for this Mac
          </span>
        </Show>
      </div>
      <span class="bk-variant-size">{bytes(variant().bytes)}</span>
      <span class="bk-variant-fit">
        <span class="bk-badge" data-fit={variant().fit}>
          {fitLabel[variant().fit]}
        </span>
        <span class="bk-faint">
          about {memory(variant().estimateBytes)} with {tokens(variant().contextTokens)} context
        </span>
      </span>
      <span class="bk-variant-action">
        <Switch>
          <Match when={variant().installed}>
            <span class="bk-badge" data-tone="accent">
              <Icon name="check" size={12} /> Installed
            </span>
          </Match>
          <Match when={download()}>
            {(item) => (
              <span class="bk-badge">
                <span class="bk-spinner" aria-hidden="true" />
                {item().bytesTotal > 0 ? `${Math.round((item().bytesDone / item().bytesTotal) * 100)}%` : "Queued"}
              </span>
            )}
          </Match>
          <Match when={noRoom()}>
            <span
              class="bk-faint"
              title={`Needs ${bytes(variant().bytes)}; ${bytes(Math.max(0, spare()))} can be used`}
            >
              Not enough disk
            </span>
          </Match>
          <Match when={true}>
            <button
              type="button"
              class="bk-button"
              data-variant={props.best ? undefined : "quiet"}
              disabled={busy() || props.repo.gated || hub.offline()}
              onClick={start}
            >
              <Icon name="download" size={14} /> Download
            </button>
          </Match>
        </Switch>
      </span>
    </li>
  )
}
