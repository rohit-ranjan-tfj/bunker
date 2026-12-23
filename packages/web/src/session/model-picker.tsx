// The model chip in the composer: which model answers, whether it fits, and how fast it ran last time.

import { MenuV2 } from "@bunker/kit/v2/menu-v2"
import { For, Show } from "solid-js"
import { useHub, type LocalModel } from "@/hub/store"
import { bytes, speed, tokens } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { navigate } from "@/shell/route"

export const fitLabel: Record<LocalModel["plan"]["fit"], string> = {
  fits: "Fits in memory",
  tight: "Tight fit",
  ssd: "Runs from disk, slowly",
  overnight: "Very slow on this Mac",
}

export function FitBadge(props: { model: LocalModel }) {
  return (
    <span class="bk-badge" data-fit={props.model.plan.fit}>
      {fitLabel[props.model.plan.fit]}
    </span>
  )
}

export function ModelPicker(props: { current?: LocalModel; onPick: (model: LocalModel) => void; disabled?: boolean }) {
  const hub = useHub()
  return (
    <MenuV2 gutter={6} placement="top-start">
      <MenuV2.Trigger class="bk-chip" disabled={props.disabled} aria-label="Model">
        <span
          class="bk-dot"
          data-status={hub.loaded()?.id === props.current?.id && props.current ? "connected" : "idle"}
          aria-hidden="true"
        />
        <span class="bk-truncate">{props.current?.name ?? "No model"}</span>
        <Show when={props.current?.quant}>{(quant) => <span class="bk-chip-sub">{quant()}</span>}</Show>
        <Icon name="chevron" size={12} />
      </MenuV2.Trigger>
      <MenuV2.Portal>
        <MenuV2.Content class="bk-model-menu">
          <Show
            when={hub.chatModels().length > 0}
            fallback={<div class="bk-model-none">No chat models are installed yet.</div>}
          >
            <MenuV2.RadioGroup value={props.current?.id}>
              <For each={hub.chatModels()}>
                {(model) => (
                  <MenuV2.RadioItem value={model.id} closeOnSelect onSelect={() => props.onPick(model)}>
                    <span class="bk-model-item">
                      <span class="bk-model-name">
                        {model.name}
                        <Show when={model.quant}>{(quant) => <span class="bk-chip-sub">{quant()}</span>}</Show>
                        <Show when={hub.loaded()?.id === model.id}>
                          <span class="bk-badge" data-tone="accent">
                            In memory
                          </span>
                        </Show>
                      </span>
                      <span class="bk-model-facts">
                        {bytes(model.bytes)} · {tokens(model.shape.contextTokens)} context
                        <Show when={speed(model.speed?.tokensPerSecond)}>{(value) => <> · {value()}</>}</Show>
                        <Show when={model.plan.fit !== "fits"}> · {fitLabel[model.plan.fit]}</Show>
                      </span>
                    </span>
                  </MenuV2.RadioItem>
                )}
              </For>
            </MenuV2.RadioGroup>
          </Show>
          <MenuV2.Separator />
          <MenuV2.Item onSelect={() => navigate({ pane: "library" })}>Manage models</MenuV2.Item>
        </MenuV2.Content>
      </MenuV2.Portal>
    </MenuV2>
  )
}
