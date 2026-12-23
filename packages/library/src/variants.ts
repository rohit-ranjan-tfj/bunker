// Turns a repository's file list into the things a person can actually download.
//
// A GGUF repository holds many quantizations side by side, one file (or split set) each. MLX and
// mflux repositories hold exactly one model, so the whole folder is the variant and the
// quantization is only visible in the repository name.

import type { RepoFile, RepoInfo } from "./hf"

export type Format = "mlx" | "gguf" | "mflux" | "other"

export type Variant = {
  /** Stable within the repository, e.g. "Q4_K_M" or "default". */
  readonly id: string
  readonly label: string
  readonly format: Format
  readonly quant?: string
  /** Bits per weight when the name states it. */
  readonly bits?: number
  /** Everything this variant needs. */
  readonly files: readonly RepoFile[]
  /** Optional extras offered with it: the GGUF vision projectors. */
  readonly companions: readonly RepoFile[]
  /** Sum of `files`, not `companions`. */
  readonly bytes: number
}

const GGUF = /\.gguf$/i
// llama.cpp names the parts of a split model "<name>-00001-of-00003.gguf".
const SPLIT = /-\d{5}-of-\d{5}$/
const SUFFIX = "(?:_(?:k|s|m|l|xl|xs|xxs|nl|\\d))"
// Q4_K_M, Q8_0, IQ4_XS, TQ1_0, F16, BF16; "UD-" is Unsloth's prefix for its dynamic quantizations.
const FILE_QUANT = new RegExp(`(?<![a-z0-9])((?:ud-)?[it]?q\\d{1,2}${SUFFIX}{0,3}|bf16|fp?16|fp?32)(?![a-z0-9])`, "gi")
// Some uploads glue the quantization to the model name ("modelQ8_0.gguf"); only trust that at the very end.
const GLUED_QUANT = new RegExp(`[it]?q\\d{1,2}${SUFFIX}{1,3}$`, "i")
// 1: "<n>bit"  2: mflux "q<n>"; the other spellings are used as they are.
const REPO_QUANT = /(?<![a-z0-9])(?:(\d{1,2})bit|q(\d{1,2})|bf16|fp16|fp32|mxfp\d)(?![a-z0-9])/gi

export function format(info: RepoInfo): Format {
  if (info.files.some((file) => GGUF.test(file.path))) return "gguf"
  const id = info.id.toLowerCase()
  // mflux repositories are also tagged `mlx`, so they have to be recognised first.
  if (id.includes("mflux") || marked(info, "mflux")) return "mflux"
  // Plain PyTorch repositories have the same two kinds of file; only the MLX markers tell them apart.
  if (
    (id.includes("mlx") || marked(info, "mlx")) &&
    info.files.some((file) => file.path === "config.json") &&
    info.files.some((file) => file.path.endsWith(".safetensors"))
  )
    return "mlx"
  return "other"
}

export function variants(info: RepoInfo): Variant[] {
  const kind = format(info)
  if (kind === "gguf") return ggufVariants(info).toSorted((a, b) => a.bytes - b.bytes)
  const files = info.files.filter((file) => file.path !== ".gitattributes")
  if (files.length === 0) return []
  const parsed = repoQuant(info.id)
  return [
    {
      id: "default",
      label: parsed?.label ?? "Default",
      format: kind,
      quant: parsed?.quant,
      bits: parsed?.bits,
      files,
      companions: [],
      bytes: total(files),
    },
  ]
}

/**
 * Groups GGUF files into loadable sets: the parts of a split file belong together, and vision
 * projectors (`mmproj`) are set aside as companions. Works on any record with a relative `path`,
 * so the installed-model scan shares it with the repository listing.
 */
export function ggufSets<File extends { readonly path: string }>(files: readonly File[]) {
  const gguf = files.filter((file) => GGUF.test(file.path) && !helper(file.path))
  return {
    companions: gguf.filter((file) => projector(file.path)),
    sets: [
      ...Map.groupBy(
        gguf.filter((file) => !projector(file.path)),
        (file) => file.path.replace(GGUF, "").replace(SPLIT, ""),
      ),
    ].map(([stem, parts]) => ({
      /** Path without the extension and split counter; unique per set. */
      stem,
      quant: ggufQuant(stem),
      files: parts.toSorted((a, b) => a.path.localeCompare(b.path)),
    })),
  }
}

/** The quantization named by a GGUF file, or by the folder it sits in: "Q4_K_M", "UD-Q4_K_XL", "BF16". */
export function ggufQuant(path: string) {
  const parts = path.replace(GGUF, "").replace(SPLIT, "").split("/")
  return fileQuant(parts.at(-1) ?? "") ?? (parts.length > 1 ? fileQuant(parts.at(-2) ?? "") : undefined)
}

/** The quantization named by an MLX or mflux repository: "4bit", "qat-4bit", "4bit-DWQ", "bf16", "mxfp4", "q8". */
export function repoQuant(repo: string): { quant: string; label: string; bits?: number } | undefined {
  const name = repo.slice(repo.indexOf("/") + 1)
  const match = [...name.matchAll(REPO_QUANT)].at(-1)
  const qat = /(?<![a-z0-9])qat(?![a-z0-9])/i.test(name)
  const dwq = /(?<![a-z0-9])dwq/i.test(name)
  if (!match) return dwq ? { quant: "DWQ", label: "DWQ" } : undefined
  const base = match[0].toLowerCase()
  const bits = quantBits(base)
  return {
    quant: [qat ? "qat" : undefined, base, dwq ? "DWQ" : undefined].filter((part) => part !== undefined).join("-"),
    label: [
      match[1] !== undefined || match[2] !== undefined ? `${bits}-bit` : base,
      qat ? "QAT" : undefined,
      dwq ? "DWQ" : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(" "),
    bits,
  }
}

/** Bits per weight stated by a quantization name, when it states one. */
export function quantBits(quant: string) {
  const float = /(?:f|fp)(16|32)$/i.exec(quant)
  if (float) return Number(float[1])
  const digits = /(?:q|mxfp)(\d{1,2})/i.exec(quant) ?? /(\d{1,2})bit/i.exec(quant)
  return digits ? Number(digits[1]) : undefined
}

function ggufVariants(info: RepoInfo): Variant[] {
  const grouped = ggufSets(info.files)
  const names = grouped.sets.map((set) => set.quant ?? set.stem.slice(set.stem.lastIndexOf("/") + 1))
  return grouped.sets.map((set, index) => ({
    // Two different models in one repository can share a quantization; then only the path is unique.
    id: names.indexOf(names[index]) === names.lastIndexOf(names[index]) ? names[index] : set.stem,
    label: names[index],
    format: "gguf",
    quant: set.quant,
    bits: set.quant ? quantBits(set.quant) : undefined,
    files: set.files,
    companions: grouped.companions,
    bytes: total(set.files),
  }))
}

function fileQuant(name: string) {
  return ([...name.matchAll(FILE_QUANT)].at(-1)?.[1] ?? GLUED_QUANT.exec(name)?.[0])?.toUpperCase()
}

/**
 * GGUF files that are not models on their own. An importance matrix is calibration data. Prediction and draft
 * heads (`MTP/mtp-…`, `dflash-…`) speed up a model that is already loaded and answer nothing by themselves.
 */
function helper(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1)
  return /imatrix\.gguf$/i.test(name) || /^(mtp|dflash)[-_.]/i.test(name) || /(^|\/)mtp\//i.test(path)
}

function projector(path: string) {
  return path
    .slice(path.lastIndexOf("/") + 1)
    .toLowerCase()
    .includes("mmproj")
}

function marked(info: RepoInfo, name: string) {
  return info.library === name || info.tags.includes(name)
}

function total(files: readonly RepoFile[]) {
  return files.reduce((sum, file) => sum + file.size, 0)
}
