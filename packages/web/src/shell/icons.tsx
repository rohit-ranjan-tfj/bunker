// Bunker's own icons: 16px, one stroke weight, drawn on a 16 by 16 grid. The kit's set covers its own
// components; these cover the panes and actions the kit has no icon for.

import { For, type ComponentProps } from "solid-js"

const paths = {
  chat: ["M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7.2L4.5 13.7V11.5a2 2 0 0 1-2-2z"],
  work: ["M2.5 5.5h11v7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z", "M6 5.5V4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5", "M2.5 8.5h11"],
  code: ["M5.5 5 2.5 8l3 3", "M10.5 5l3 3-3 3", "M9 3.5 7 12.5"],
  images: ["M2.5 3.5h11v9h-11z", "M2.5 10.5 5.7 7.6l2.6 2.3 1.9-1.6 3.3 2.9", "M10.6 6.1h.01"],
  swarms: [
    "M8 2.2 9.6 3.1v1.8L8 5.8 6.4 4.9V3.1z",
    "M3.9 9.2 5.5 10.1v1.8L3.9 12.8 2.3 11.9v-1.8z",
    "M12.1 9.2 13.7 10.1v1.8L12.1 12.8 10.5 11.9v-1.8z",
    "M7 5.6 4.8 9.4",
    "M9 5.6 11.2 9.4",
    "M5.6 11h4.8",
  ],
  browser: ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z", "M2.5 8h11", "M8 2.5c-3 3.3-3 7.7 0 11", "M8 2.5c3 3.3 3 7.7 0 11"],
  automations: ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z", "M8 5v3.2l2.2 1.3"],
  inbox: ["M2.5 9.5 4.3 3.5h7.4l1.8 6v3h-11z", "M2.5 9.5h3.2l.8 1.5h3l.8-1.5h3.2"],
  library: ["M8 2.5 13.5 5v6L8 13.5 2.5 11V5z", "M2.5 5 8 7.5 13.5 5", "M8 7.5v6"],
  settings: [
    "M6.6 2.5h2.8l.4 1.7 1.5.9 1.7-.5 1.4 2.4-1.3 1.2v1.6l1.3 1.2-1.4 2.4-1.7-.5-1.5.9-.4 1.7H6.6l-.4-1.7-1.5-.9-1.7.5-1.4-2.4 1.3-1.2V8.2L1.6 7l1.4-2.4 1.7.5 1.5-.9z",
    "M8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z",
  ],
  plus: ["M8 3.5v9", "M3.5 8h9"],
  search: ["M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z", "M10.3 10.3 13.5 13.5"],
  send: ["M8 12.5v-9", "M4.2 7.2 8 3.4l3.8 3.8"],
  stop: ["M4.5 4.5h7v7h-7z"],
  attach: ["M12.6 7.4 8 12a2.8 2.8 0 0 1-4-4l5-5a1.9 1.9 0 0 1 2.7 2.7L6.8 10.6a.95.95 0 0 1-1.3-1.3L9.9 4.9"],
  chevron: ["M4.5 6.5 8 10l3.5-3.5"],
  check: ["M3.5 8.3 6.6 11.4 12.5 4.9"],
  close: ["M4 4l8 8", "M12 4l-8 8"],
  sidebar: ["M2.5 3.5h11v9h-11z", "M6 3.5v9"],
  dots: ["M4 8h.01", "M8 8h.01", "M12 8h.01"],
  pin: ["M6 2.5h4l-.6 4 2.1 2.2H4.5L6.6 6.5z", "M8 8.7v4.8"],
  trash: ["M3 4.5h10", "M6.2 4.5V3h3.6v1.5", "M4.3 4.5l.6 8.5h6.2l.6-8.5", "M6.8 7v3.8", "M9.2 7v3.8"],
  edit: ["M3 13l.6-2.8L10.9 3a1.3 1.3 0 0 1 1.8 0l.3.3a1.3 1.3 0 0 1 0 1.8L5.8 12.4z", "M9.8 4.1 11.9 6.2"],
  download: ["M8 2.5v7.5", "M4.8 7 8 10.2 11.2 7", "M3 13h10"],
  folder: ["M2.5 4.5a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"],
  memory: ["M3.5 4.5h9v7h-9z", "M6 4.5v-2", "M10 4.5v-2", "M6 13.5v-2", "M10 13.5v-2", "M6 7h4v2H6z"],
  bolt: ["M8.8 2.5 4 9h3.4l-.6 4.5L12 7H8.4z"],
  brain: [
    "M6.2 3a2 2 0 0 0-2 2 2 2 0 0 0-1.2 3.3A2 2 0 0 0 4.4 11.6 1.9 1.9 0 0 0 8 12V4.3A1.6 1.6 0 0 0 6.2 3z",
    "M9.8 3a2 2 0 0 1 2 2 2 2 0 0 1 1.2 3.3 2 2 0 0 1-1.4 3.3A1.9 1.9 0 0 1 8 12",
  ],
  sun: ["M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z", "M8 1.8v1.4", "M8 12.8v1.4", "M1.8 8h1.4", "M12.8 8h1.4", "M3.6 3.6l1 1", "M11.4 11.4l1 1", "M3.6 12.4l1-1", "M11.4 4.6l1-1"],
  moon: ["M12.8 9.4A5.3 5.3 0 0 1 6.6 3.2a5.3 5.3 0 1 0 6.2 6.2z"],
  eject: ["M4 9.5 8 4l4 5.5z", "M4 12.5h8"],
  play: ["M5 3.5v9l7.5-4.5z"],
  info: ["M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z", "M8 7.3v3.7", "M8 5.1h.01"],
  warning: ["M8 2.8 14 13H2z", "M8 6.6v3", "M8 11.3h.01"],
  external: ["M9 3h4v4", "M13 3 7.5 8.5", "M11.5 9.5v3.5h-8.5v-8.5h3.5"],
  copy: ["M5.5 5.5h7v7h-7z", "M3.5 10.5v-7h7"],
  refresh: ["M12.9 8A4.9 4.9 0 1 1 11.4 4.5", "M11.6 2.2v2.6H9"],
  eye: ["M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z", "M8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4z"],
  terminal: ["M2.5 3.5h11v9h-11z", "M5 6.5 7 8l-2 1.5", "M8.5 9.8H11"],
  command: ["M6 6h4v4H6z", "M6 6V4.5A1.5 1.5 0 1 0 4.5 6z", "M10 6V4.5A1.5 1.5 0 1 1 11.5 6z", "M6 10v1.5A1.5 1.5 0 1 1 4.5 10z", "M10 10v1.5a1.5 1.5 0 1 0 1.500-1.5z"],
} as const

export type IconName = keyof typeof paths

export function Icon(props: { name: IconName; size?: number } & Omit<ComponentProps<"svg">, "name">) {
  return (
    <svg
      width={props.size ?? 16}
      height={props.size ?? 16}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.25"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      class={props.class}
      classList={props.classList}
    >
      <For each={paths[props.name]}>{(d) => <path d={d} />}</For>
    </svg>
  )
}
