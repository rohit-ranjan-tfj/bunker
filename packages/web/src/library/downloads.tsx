// The download queue: what is coming in, how fast, and the controls to pause, resume or drop it.

import { For, Show } from "solid-js"
import type { Download } from "@/hub/client"
import { useHub } from "@/hub/store"
import { bytes, remaining } from "@/lib/format"
import { Icon } from "@/shell/icons"

const statusLabel: Record<Download["status"], string> = {
  queued: "Waiting",
  downloading: "Downloading",
  paused: "Paused",
  verifying: "Checking files",
  done: "Installed",
  failed: "Failed",
  cancelled: "Cancelled",
}

export function DownloadList(props: { guard: (work: Promise<unknown>) => Promise<unknown> }) {
  const hub = useHub()
  const visible = () => hub.downloads().filter((item) => item.status !== "cancelled")
  return (
    <Show when={visible().length > 0}>
      <section aria-label="Downloads">
        <div class="bk-section-head">
          <h2>Downloads</h2>
        </div>
        <div class="bk-cards">
          <For each={visible()}>{(item) => <DownloadRow download={item} guard={props.guard} />}</For>
        </div>
      </section>
    </Show>
  )
}

function DownloadRow(props: { download: Download; guard: (work: Promise<unknown>) => Promise<unknown> }) {
  const hub = useHub()
  const item = () => props.download
  const share = () => (item().bytesTotal > 0 ? Math.min(100, (item().bytesDone / item().bytesTotal) * 100) : 0)
  const moving = () => item().status === "downloading" || item().status === "verifying"
  const api = hub.api.library.downloads
  const detail = () => {
    if (item().status === "failed") return item().error ?? "The download failed."
    if (item().status === "done") return `${bytes(item().bytesTotal)} installed`
    const parts = [`${bytes(item().bytesDone)} of ${bytes(item().bytesTotal)}`]
    if (item().status === "downloading" && item().bytesPerSecond > 0) {
      parts.push(`${bytes(item().bytesPerSecond)}/s`)
      const left = remaining(item().etaSeconds)
      if (left) parts.push(`${left} left`)
    }
    return parts.join(" · ")
  }

  return (
    <article class="bk-card bk-download" data-status={item().status}>
      <div class="bk-card-main">
        <div class="bk-card-title">
          <h3>{item().repo.split("/").at(-1)}</h3>
          <Show when={item().variant !== "default"}>
            <span class="bk-chip-sub">{item().variant}</span>
          </Show>
          <span
            class="bk-badge"
            data-tone={item().status === "done" ? "accent" : item().status === "failed" ? "danger" : undefined}
          >
            <Show when={moving()}>
              <span class="bk-spinner" aria-hidden="true" />
            </Show>
            {statusLabel[item().status]}
          </span>
        </div>
        <p class="bk-card-sub" data-tone={item().status === "failed" ? "danger" : undefined}>
          {detail()}
        </p>
        <Show when={item().status !== "done"}>
          <div
            class="bk-progress"
            role="progressbar"
            aria-label={`Download of ${item().repo}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(share())}
          >
            <span style={{ width: `${share()}%` }} />
          </div>
        </Show>
      </div>
      <div class="bk-card-actions">
        <Show when={item().status === "downloading" || item().status === "queued"}>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            onClick={() => void props.guard(api.pause(item().id))}
          >
            Pause
          </button>
        </Show>
        <Show when={item().status === "paused" || item().status === "failed"}>
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            onClick={() => void props.guard(api.resume(item().id))}
          >
            <Icon name="play" size={14} /> {item().status === "failed" ? "Try again" : "Resume"}
          </button>
        </Show>
        <Show
          when={item().status === "done"}
          fallback={
            <button
              type="button"
              class="bk-button"
              data-variant="quiet"
              title="Stop and delete the partial files"
              onClick={() => void props.guard(api.cancel(item().id))}
            >
              Cancel
            </button>
          }
        >
          <button
            type="button"
            class="bk-button"
            data-variant="quiet"
            onClick={() => void props.guard(api.clear(item().id))}
          >
            Dismiss
          </button>
        </Show>
      </div>
    </article>
  )
}
