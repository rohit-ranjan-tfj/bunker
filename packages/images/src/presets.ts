// The sizes the app offers.
//
// Nothing here has been timed on a 16 GB Mac, and every note says so. The one measurement mflux
// publishes for the first model, FLUX 3 Image Klein at 4 bits (mflux/models/flux3/README.md), is
// from an M4 Pro with 64 GB at 1024 x 1024: 7.0 s per step over 16 steps, and a peak of 18.5 GB
// that mflux says predates its current decoder (1.6 GB for the decode at that size, down from
// 13.8 GB). `pixels` is plain arithmetic, given as a guide to how the sizes compare.

export type Preset = {
  readonly id: "draft" | "small" | "square" | "landscape" | "portrait"
  readonly label: string
  readonly width: number
  readonly height: number
  /** Pixels as a share of 1024 x 1024. */
  readonly pixels: number
  /** True once memory and time have been measured on this kind of Mac. None has been. */
  readonly measured: boolean
  readonly note: string
}

const UNMEASURED = "Memory and time are unmeasured on a 16 GB Mac."

export const presets: readonly Preset[] = [
  {
    id: "draft",
    label: "Draft",
    width: 512,
    height: 512,
    pixels: 0.25,
    measured: false,
    note: `A quarter of the pixels of 1024 x 1024, for trying a prompt. ${UNMEASURED}`,
  },
  {
    id: "small",
    label: "Small",
    width: 768,
    height: 768,
    pixels: 0.5625,
    measured: false,
    note: `A little over half the pixels of 1024 x 1024. ${UNMEASURED}`,
  },
  {
    id: "square",
    label: "Square",
    width: 1024,
    height: 1024,
    pixels: 1,
    measured: false,
    note: `The size the models are made for. mflux reports 7.0 s per step for FLUX 3 Image Klein at 4 bits on an M4 Pro with 64 GB. ${UNMEASURED}`,
  },
  {
    id: "landscape",
    label: "Landscape",
    width: 1024,
    height: 768,
    pixels: 0.75,
    measured: false,
    note: `Three quarters of the pixels of 1024 x 1024. ${UNMEASURED}`,
  },
  {
    id: "portrait",
    label: "Portrait",
    width: 768,
    height: 1024,
    pixels: 0.75,
    measured: false,
    note: `Three quarters of the pixels of 1024 x 1024. ${UNMEASURED}`,
  },
]
