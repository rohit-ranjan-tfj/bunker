// Bunker's own model picks: the cards at the top of Models. One entry per model.
//
// To add a pick, copy an entry and change it. Every field:
//   repo         the Hugging Face repository, exactly as owner/name
//   title        the name shown on the card
//   role         what it is for: "chat", "image", "embedding", "reranker", "speech-to-text", "text-to-speech"
//                or "browser"
//   tier         a one-word label on the card, such as Fast, Balanced, Images
//   why          one or two plain sentences on when to choose it
//   approxBytes  the download size in bytes (3.06e9 is 3.06 GB); the real size is read when the card opens
//   variant      only for a repository with several sizes: the one to take, such as "Q4_K_M"
//
// Only add models from their authors or from the mlx-community, mflux-community, unsloth and bartowski
// organisations, and check the repository exists first.

import type { CatalogEntry } from "./api"

/** A starting set that is known to run on a 16 GB Mac, one per job. */
export const catalog: readonly Omit<CatalogEntry, "installed">[] = [
  {
    repo: "mlx-community/Qwen3.5-4B-MLX-4bit",
    title: "Qwen3.5 4B",
    role: "chat",
    tier: "Fast",
    why: "Quick everyday chat and the best size for swarms. Sees images.",
    approxBytes: 3.06e9,
  },
  {
    repo: "mlx-community/Qwen3.5-9B-MLX-4bit",
    title: "Qwen3.5 9B",
    role: "chat",
    tier: "Balanced",
    why: "Better reasoning and coding. The largest that stays fully in memory with room for context.",
    approxBytes: 5.98e9,
  },
  {
    repo: "unsloth/gemma-4-26B-A4B-it-GGUF",
    title: "Gemma 4 26B",
    role: "chat",
    tier: "Slow",
    why: "Much the most capable model that runs here, and larger than this Mac's memory: it is read from the SSD as it works. The first answer of a conversation takes about a minute, then it writes 4 to 7 tokens a second. For hard questions, and for work sent for later.",
    approxBytes: 13.6e9,
    variant: "UD-IQ4_XS",
  },
  {
    repo: "unsloth/Qwen3.5-4B-GGUF",
    title: "Qwen3.5 4B (GGUF)",
    role: "chat",
    tier: "Fast",
    why: "The same model for the llama.cpp engine, to compare speed and quality.",
    approxBytes: 2.74e9,
    variant: "Q4_K_M",
  },
  {
    repo: "bartowski/allenai_molmoweb2_4B-GGUF",
    title: "MolmoWeb 2 4B",
    role: "browser",
    tier: "Browser",
    why: "Reads screenshots and operates web pages. Used by the Browser pane.",
    approxBytes: 3.2e9,
    variant: "Q4_K_M",
  },
  {
    repo: "mflux-community/flux-3-image-klein-mflux-q4",
    title: "FLUX 3 Image Klein",
    role: "image",
    tier: "Images",
    why: "Generates and edits pictures. Used by the Images pane.",
    approxBytes: 5.33e9,
  },
  {
    repo: "mlx-community/embeddinggemma-2-8bit",
    title: "EmbeddingGemma 2",
    role: "embedding",
    tier: "Knowledge",
    why: "Lets Bunker search your folders and old conversations by meaning. Small and quick.",
    approxBytes: 1.27e9,
  },
  {
    repo: "mlx-community/Qwen3-Reranker-0.6B-4bit",
    title: "Qwen3 Reranker 0.6B",
    role: "reranker",
    tier: "Knowledge",
    why: "Puts search results in a better order. Optional; search works without it.",
    approxBytes: 0.35e9,
  },
  {
    repo: "mlx-community/parakeet-tdt-0.6b-v3",
    title: "Parakeet 0.6B",
    role: "speech-to-text",
    tier: "Voice",
    why: "Dictation and transcripts of audio files, in 25 European languages.",
    approxBytes: 2.51e9,
  },
  {
    repo: "mlx-community/Kokoro-82M-bf16",
    title: "Kokoro 82M",
    role: "text-to-speech",
    tier: "Voice",
    why: "Reads answers aloud.",
    approxBytes: 0.39e9,
  },
]
