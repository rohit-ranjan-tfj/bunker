// Choosing the folder a Work or Code session runs in. The agent can read that folder and asks before it
// changes anything in it, so the choice is always the user's and always visible.

import type { FolderListing } from "@bunker/hub/api"
import { createResource, createSignal, For, Show } from "solid-js"
import { useHub } from "@/hub/store"
import { describeError, folderName, tildePath } from "@/lib/format"
import { Icon } from "@/shell/icons"
import { Modal } from "@/shell/modal"

export function FolderPicker(props: { current: string; onPick: (folder: string) => void; onClose: () => void }) {
  const hub = useHub()
  const [path, setPath] = createSignal(props.current)
  const [problem, setProblem] = createSignal<string>()
  const [naming, setNaming] = createSignal(false)
  const [name, setName] = createSignal("")
  const [listing, { mutate }] = createResource(path, (target) =>
    hub.api
      .get<FolderListing>(`/files/folders?${new URLSearchParams({ path: target })}`)
      .then((result) => {
        setProblem(undefined)
        return result
      })
      .catch((cause: unknown) => {
        setProblem(describeError(cause))
        return undefined
      }),
  )
  const [recent] = createResource(() => hub.api.get<string[]>("/files/recent").catch(() => []))
  const home = () => listing()?.home ?? hub.status.home.replace(/\/Bunker$/, "")
  // The trail from the home folder down to here, each step a place to jump back to.
  const trail = () => {
    const current = listing()?.path ?? path()
    const root = home()
    if (!current.startsWith(root)) return [{ name: folderName(current), path: current }]
    const parts = current.slice(root.length).split("/").filter(Boolean)
    return [
      { name: "Home", path: root },
      ...parts.map((part, index) => ({ name: part, path: `${root}/${parts.slice(0, index + 1).join("/")}` })),
    ]
  }

  function create() {
    const parent = listing()?.path
    if (!parent || !name().trim()) return
    void hub.api
      .post<FolderListing>("/files/folders", { parent, name: name().trim() })
      .then((created) => {
        setNaming(false)
        setName("")
        mutate(created)
        setPath(created.path)
      })
      .catch((cause: unknown) => setProblem(describeError(cause)))
  }

  function choose() {
    const chosen = listing()?.path
    if (!chosen) return
    void hub.api.post("/files/recent", { path: chosen }).catch(() => undefined)
    props.onPick(chosen)
  }

  return (
    <Modal
      title="Choose a folder"
      onClose={props.onClose}
      footer={
        <>
          <Show
            when={naming()}
            fallback={
              <button type="button" class="bk-button" data-variant="quiet" onClick={() => setNaming(true)}>
                <Icon name="plus" size={14} /> New folder
              </button>
            }
          >
            <form
              class="bk-inline-form"
              onSubmit={(event) => {
                event.preventDefault()
                create()
              }}
            >
              <input
                type="text"
                placeholder="Folder name"
                aria-label="New folder name"
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
                data-autofocus=""
              />
              <button type="submit" class="bk-button" data-variant="quiet" disabled={!name().trim()}>
                Create
              </button>
            </form>
          </Show>
          <span class="bk-grow" />
          <button type="button" class="bk-button" data-variant="quiet" onClick={props.onClose}>
            Cancel
          </button>
          <button type="button" class="bk-button" disabled={!listing()} onClick={choose}>
            Use this folder
          </button>
        </>
      }
    >
      <p class="bk-modal-lead">
        Bunker can read everything in the folder you choose, and asks before it changes or runs anything there.
      </p>
      <Show when={(recent() ?? []).length > 0}>
        <div class="bk-recent" aria-label="Recent folders">
          <For each={recent()}>
            {(folder) => (
              <button type="button" class="bk-chip" data-quiet="" title={folder} onClick={() => setPath(folder)}>
                <Icon name="folder" size={13} />
                <span class="bk-truncate">{folderName(folder)}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <nav class="bk-trail" aria-label="Location">
        <For each={trail()}>
          {(step, index) => (
            <>
              <Show when={index() > 0}>
                <span aria-hidden="true">/</span>
              </Show>
              <button type="button" disabled={step.path === listing()?.path} onClick={() => setPath(step.path)}>
                {step.name}
              </button>
            </>
          )}
        </For>
      </nav>
      <Show when={problem()}>
        <div class="bk-error" role="alert">
          <span>{problem()}</span>
        </div>
      </Show>
      <div class="bk-folders" role="listbox" aria-label="Folders">
        <Show when={listing()} keyed>
          {(current) => (
            <For
              each={current.folders}
              fallback={
                <p class="bk-faint bk-pad">
                  No folders inside {tildePath(current.path, current.home)}. It holds {current.files}{" "}
                  {current.files === 1 ? "file" : "files"}.
                </p>
              }
            >
              {(folder) => (
                <button
                  type="button"
                  class="bk-folder"
                  role="option"
                  aria-selected="false"
                  onClick={() => setPath(folder.path)}
                >
                  <Icon name="folder" size={15} />
                  <span class="bk-truncate">{folder.name}</span>
                  <Icon name="chevron" size={12} class="bk-turn" />
                </button>
              )}
            </For>
          )}
        </Show>
      </div>
      <p class="bk-faint bk-chosen">
        <Show when={listing()} keyed>
          {(current) => (
            <>
              Selected: <strong>{tildePath(current.path, current.home)}</strong> · {current.files}{" "}
              {current.files === 1 ? "file" : "files"}, {current.folders.length}{" "}
              {current.folders.length === 1 ? "folder" : "folders"}
            </>
          )}
        </Show>
      </p>
    </Modal>
  )
}
