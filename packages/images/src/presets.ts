// The sizes the app offers.
//
// Timed on a MacBook Air M5 with 16 GB (fanless), FLUX 3 Image Klein at 4 bits, 16 steps, mflux 0.25, with about
// 9 GB already held by other apps (24 Dec 2026), and MLX allowed to keep 1 GB for reuse (the hub's setting):
//
//   512 x 512     20 s    (timed before the 1 GB limit)
//   768 x 768     50 s    worker peaks at 6.8 GB, nothing pushed to swap
//   1024 x 1024   98 s    worker peaks at 6.9 GB, nothing pushed to swap
//   an edit of a 768 x 768 picture: 125 s, 7.4 GB;  of a 1024 x 1024 picture: 264 s, 8.1 GB, about 1.3 GB to swap
//
// Times include loading the model. Without the limit the worker reached 12.3 GB in an edit and 2 to 5 GB of other
// apps went to swap (docs/DECISIONS.md, D24). For comparison, mflux reports 7.0 s per step at 1024 x 1024 on an
// M4 Pro with 64 GB (mflux/models/flux3/README.md); here a step takes about 5 s.
// `pixels` is plain arithmetic, given as a guide to how the sizes compare.

export type Preset = {
  readonly id: "draft" | "small" | "square" | "landscape" | "portrait"
  readonly label: string
  readonly width: number
  readonly height: number
  /** Pixels as a share of 1024 x 1024. */
  readonly pixels: number
  /** True when this exact size was timed on a 16 GB MacBook Air M5; the others are placed between those. */
  readonly measured: boolean
  readonly note: string
}

/** The size the form starts on: the largest that leaves room for other apps on a 16 GB Mac. */
export const defaultPreset: Preset["id"] = "small"

export const presets: readonly Preset[] = [
  {
    id: "draft",
    label: "Draft",
    width: 512,
    height: 512,
    pixels: 0.25,
    measured: true,
    note: "For trying a prompt. About 20 seconds on a 16 GB MacBook Air.",
  },
  {
    id: "small",
    label: "Small",
    width: 768,
    height: 768,
    pixels: 0.5625,
    measured: true,
    note: "About 50 seconds on a 16 GB MacBook Air.",
  },
  {
    id: "square",
    label: "Square",
    width: 1024,
    height: 1024,
    pixels: 1,
    measured: true,
    note: "The size the models are made for. About a minute and a half on a 16 GB MacBook Air.",
  },
  {
    id: "landscape",
    label: "Landscape",
    width: 1024,
    height: 768,
    pixels: 0.75,
    measured: false,
    note: "Between Small and Square in time and memory; not timed on its own.",
  },
  {
    id: "portrait",
    label: "Portrait",
    width: 768,
    height: 1024,
    pixels: 0.75,
    measured: false,
    note: "Between Small and Square in time and memory; not timed on its own.",
  },
]
