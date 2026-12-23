import { Icon } from "./icons"
import { paneInfo } from "./panes"
import type { PaneID } from "./route"

/** The body of a pane that is not built yet. */
export function Soon(props: { pane: PaneID; onToggleSidebar: () => void }) {
  const info = () => paneInfo(props.pane)
  return (
    <>
      <header class="bk-header">
        <button type="button" class="bk-icon-button" aria-label="Toggle sidebar" onClick={props.onToggleSidebar}>
          <Icon name="sidebar" />
        </button>
        <h1 class="bk-header-title">{info().label}</h1>
      </header>
      <div class="bk-empty">
        <div class="bk-empty-icon">
          <Icon name={info().icon} size={22} />
        </div>
        <h2>{info().label}</h2>
        <p>{info().summary}</p>
        <p class="bk-faint">This pane is being built.</p>
      </div>
    </>
  )
}
