// The sizes the app offers.
//
// Timed on a MacBook Air M5 with 16 GB (fanless), FLUX 3 Image Klein at 4 bits, 16 steps, mflux 0.25, with about
// 9 GB already held by other apps (24 Dec 2026):
//
//   512 x 512     20 s    about 0.4 to 0.9 GB pushed to swap
//   768 x 768     45 s    about 1.5 GB pushed to swap
//   1024 x 1024   82 s    about 3.4 GB pushed to swap
//   an edit of a 1024 x 1024 picture: 249 s, about 5 GB pushed to swap
//
// Times include loading the model. Everything finished; the larger sizes lean on the disk while they run, and the
// memory comes back when the image model is released. For comparison, mflux reports 7.0 s per step at
// 1024 x 1024 on an M4 Pro with 64 GB (mflux/models/flux3/README.md); here a step takes about 4.7 s.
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
    note: "About 45 seconds on a 16 GB MacBook Air, and it leaves room for your other apps.",
  },
  {
    id: "square",
    label: "Square",
    width: 1024,
    height: 1024,
    pixels: 1,
    measured: true,
    note: "The size the models are made for. About 80 seconds on a 16 GB MacBook Air; with other apps open it borrows 3 to 5 GB from the disk while it runs.",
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
