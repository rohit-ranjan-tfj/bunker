// How Bunker's picture tools look in a conversation: the pictures themselves, right under the step that found or
// made them. Without this a reader sees one line naming the tool and has to go and look elsewhere.

import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import { parseFound } from "@bunker/hub/found"
import type { ImageJob } from "@bunker/hub/api"
import { BasicTool, GenericTool } from "@bunker/session-ui/basic-tool"
import { ToolRegistry } from "@bunker/session-ui/message-part"
import { useHub } from "@/hub/store"
import { useClient } from "@/server/client"
import { madePicture, savedPictures } from "./artifacts"

/**
 * A picture kept in Bunker's data folder, fetched through the signed-in connection and shown from memory. A click
 * shows it at full width, and another makes it small again.
 */
function FilePicture(props: { file: string; alt: string }) {
  const client = useClient()
  const [url, setUrl] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  const [large, setLarge] = createSignal(false)
  createEffect(
    on(
      () => props.file,
      (file) => {
        setFailed(false)
        void client
          .fetch(`/api/bunker/files/raw?${new URLSearchParams({ path: file })}`)
          .then((response) => (response.ok ? response.blob() : Promise.reject(new Error("unreadable"))))
          .then((blob) => {
            const previous = url()
            setUrl(URL.createObjectURL(blob))
            if (previous) URL.revokeObjectURL(previous)
          })
          .catch(() => setFailed(true))
      },
    ),
  )
  onCleanup(() => {
    const last = url()
    if (last) URL.revokeObjectURL(last)
  })
  return (
    <Show
      when={!failed()}
      fallback={<div class="bk-chat-picture-gone">This picture is no longer kept on this Mac.</div>}
    >
      <Show when={url()} fallback={<div class="bk-chat-picture-wait" aria-hidden="true" />}>
        {(source) => (
          <button
            type="button"
            class="bk-chat-picture"
            data-large={large() ? "" : undefined}
            aria-label={large() ? "Make the picture smaller" : "Make the picture larger"}
            onClick={() => setLarge((value) => !value)}
          >
            <img src={source()} alt={props.alt} />
          </button>
        )}
      </Show>
    </Show>
  )
}

ToolRegistry.register({
  name: "bunker_image_search",
  render(props) {
    const query = () => (typeof props.input.query === "string" ? props.input.query : "")
    const pictures = createMemo(() => (props.status === "completed" ? parseFound(props.output ?? "") : []))
    return (
      <>
        <BasicTool
          icon="magnifying-glass"
          status={props.status}
          trigger={{ title: "Web pictures", subtitle: query() }}
          hideDetails
        />
        <Show when={pictures().length > 0}>
          <div class="bk-chat-pictures" data-count={Math.min(pictures().length, 3)}>
            <For each={pictures()}>
              {(picture) => (
                <figure>
                  <FilePicture file={picture.file} alt={picture.seen ?? picture.about ?? picture.title} />
                  <figcaption>
                    <a href={picture.source} target="_blank" rel="noopener noreferrer">
                      {picture.title}
                    </a>
                    <Show when={picture.credit}>
                      <span>{picture.credit}</span>
                    </Show>
                  </figcaption>
                </figure>
              )}
            </For>
          </div>
        </Show>
      </>
    )
  },
})

ToolRegistry.register({
  name: "bunker_python",
  render(props) {
    const pictures = createMemo(() => (props.status === "completed" ? savedPictures(props.output ?? "") : []))
    return (
      <>
        <GenericTool {...props} />
        <Show when={pictures().length > 0}>
          <div class="bk-chat-pictures" data-count={Math.min(pictures().length, 3)}>
            <For each={pictures()}>
              {(file) => (
                <figure>
                  <FilePicture file={file} alt="A chart made from the data" />
                </figure>
              )}
            </For>
          </div>
        </Show>
      </>
    )
  },
})

ToolRegistry.register({
  name: "bunker_image_generate",
  render(props) {
    const hub = useHub()
    const prompt = () => (typeof props.input.prompt === "string" ? props.input.prompt.trim() : "")
    const working = () => props.status === "pending" || props.status === "running"
    const file = createMemo(() => (props.status === "completed" ? madePicture(props.output ?? "") : undefined))
    // The job this step started, to say how far along it is: a picture takes a minute or two.
    const [job, setJob] = createSignal<ImageJob>()
    const mine = (item: ImageJob) => item.kind === "generate" && item.input.prompt.trim() === prompt()
    onMount(() => {
      if (!working()) return
      void hub.api.images.info().then(
        (info) => setJob((current) => current ?? info.jobs.findLast((item) => mine(item) && !item.endedAt)),
        () => undefined,
      )
    })
    hub.on((event) => {
      if (event.type !== "images.updated" || event.event.type !== "job" || !working()) return
      if (mine(event.event.job)) setJob(event.event.job)
    })
    const progress = () => {
      const current = job()
      if (!current || current.status === "queued") return "Waiting for the image model"
      if (current.step === 0) return "Starting: the image model is loading"
      return `Step ${current.step} of ${current.steps}`
    }
    return (
      <>
        <BasicTool icon="photo" status={props.status} trigger={{ title: "Picture", subtitle: prompt() }} hideDetails />
        <Show when={working()}>
          <div class="bk-chat-making" role="status">
            <span>Making the picture. {progress()}</span>
            <div class="bk-progress" data-waiting={job()?.step ? undefined : ""}>
              <span
                style={{ width: `${job()?.steps ? Math.round(((job()?.step ?? 0) / (job()?.steps ?? 1)) * 100) : 0}%` }}
              />
            </div>
          </div>
        </Show>
        <Show when={file()}>
          {(saved) => (
            <div class="bk-chat-pictures" data-count="1">
              <figure>
                <FilePicture file={saved()} alt={prompt()} />
              </figure>
            </div>
          )}
        </Show>
      </>
    )
  },
})
