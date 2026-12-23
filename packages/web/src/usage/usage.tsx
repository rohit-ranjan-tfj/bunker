// The Usage section of Settings: how much the models on this Mac have been used, by day, by model and by
// what the work was. Counts only; nothing that was said is kept.

import type { UsageInfo, UsageRow } from "@bunker/hub/api"
import { createResource, createSignal, For, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { count } from "@/lib/format"
import { duration, pace, shortDay } from "./figures"

const spans = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 365, label: "A year" },
] as const

const workLabel: Record<string, string> = {
  chat: "Chat",
  work: "Work",
  code: "Code",
  maintain: "Maintain",
  housekeeping: "Naming and shortening conversations",
  voice: "Teaching a model your voice",
  features: "Swarms, arena, browser and search",
}

const total = (row: UsageRow) => row.promptTokens + row.completionTokens

export function UsageSection() {
  const hub = useHub()
  const [days, setDays] = createSignal<number>(30)
  const [info, { refetch }] = createResource(days, (span) => hub.api.get<UsageInfo>(`/usage?days=${span}`))
  const most = () => Math.max(1, ...(info.latest?.days ?? []).map(total))
  const clear = () => {
    if (!confirm("Forget all usage counts? Conversations are not touched.")) return
    void hub.api.delete("/usage").then(() => refetch())
  }

  return (
    <section class="bk-setting-group" aria-labelledby="set-usage">
      <div class="bk-section-head">
        <h2 id="set-usage">Usage</h2>
        <div class="bk-tabs" role="radiogroup" aria-label="Span">
          <For each={spans}>
            {(span) => (
              <button
                type="button"
                role="radio"
                aria-checked={days() === span.days}
                aria-selected={days() === span.days}
                onClick={() => setDays(span.days)}
              >
                {span.label}
              </button>
            )}
          </For>
        </div>
      </div>
      <Show when={info.latest} fallback={<p class="bk-faint">Counting…</p>}>
        {(usage) => (
          <Show
            when={usage().total.requests > 0}
            fallback={
              <p class="bk-faint">
                Nothing in this span yet. Bunker counts requests, tokens and time here; it keeps nothing of what was
                said.
              </p>
            }
          >
            <section class="bk-stats">
              <div class="bk-stat">
                <span class="bk-stat-label">Tokens</span>
                <span class="bk-stat-value">{count(total(usage().total))}</span>
                <span class="bk-stat-note">
                  {count(usage().total.promptTokens)} read, {count(usage().total.completionTokens)} written
                </span>
              </div>
              <div class="bk-stat">
                <span class="bk-stat-label">Requests</span>
                <span class="bk-stat-value">{usage().total.requests.toLocaleString()}</span>
                <span class="bk-stat-note">
                  {usage().total.failed > 0 ? `${usage().total.failed} did not finish` : "all finished"}
                </span>
              </div>
              <div class="bk-stat">
                <span class="bk-stat-label">Model time</span>
                <span class="bk-stat-value">{duration(usage().total.busyMs)}</span>
                <span class="bk-stat-note">{pace(usage().total) ?? "no pace yet"} overall</span>
              </div>
            </section>

            <figure class="bk-usage-chart">
              <div
                class="bk-usage-bars"
                role="img"
                aria-label={`Tokens per day over ${usage().days.length} days. The busiest day had ${count(most())}.`}
              >
                <For each={usage().days}>
                  {(day) => (
                    <span
                      class="bk-usage-bar"
                      title={`${shortDay(day.day)}: ${count(total(day))} tokens in ${day.requests} requests`}
                    >
                      <span style={{ height: `${total(day) === 0 ? 0 : Math.max(2, (total(day) / most()) * 100)}%` }} />
                    </span>
                  )}
                </For>
              </div>
              <figcaption>
                <span>{shortDay(usage().days[0].day)}</span>
                <span>Tokens per day, up to {count(most())}</span>
                <span>{shortDay(usage().days[usage().days.length - 1].day)}</span>
              </figcaption>
            </figure>

            <table class="bk-usage-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Requests</th>
                  <th>Read</th>
                  <th>Written</th>
                  <th>Time</th>
                  <th>Pace</th>
                </tr>
              </thead>
              <tbody>
                <For each={usage().models}>
                  {(model) => (
                    <tr>
                      <td title={model.id}>{model.name}</td>
                      <td>{model.requests.toLocaleString()}</td>
                      <td>{count(model.promptTokens)}</td>
                      <td>{count(model.completionTokens)}</td>
                      <td>{duration(model.busyMs)}</td>
                      <td>{pace(model) ?? "–"}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>

            <table class="bk-usage-table">
              <thead>
                <tr>
                  <th>Used for</th>
                  <th>Requests</th>
                  <th>Read</th>
                  <th>Written</th>
                  <th>Time</th>
                  <th>Share</th>
                </tr>
              </thead>
              <tbody>
                <For each={usage().work}>
                  {(item) => (
                    <tr>
                      <td>{workLabel[item.work] ?? item.work}</td>
                      <td>{item.requests.toLocaleString()}</td>
                      <td>{count(item.promptTokens)}</td>
                      <td>{count(item.completionTokens)}</td>
                      <td>{duration(item.busyMs)}</td>
                      <td>{Math.round((total(item) / Math.max(1, total(usage().total))) * 100)}%</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <p class="bk-faint">
              Counted since {usage().since ? shortDay(usage().since ?? "") : "today"}. Only counts are kept, never what
              was said.{" "}
              <button type="button" class="bk-link" onClick={clear}>
                Forget these counts
              </button>
            </p>
          </Show>
        )}
      </Show>
    </section>
  )
}
