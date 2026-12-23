# Decisions

Choices made during the unattended build, newest last. Each entry says what was chosen, what it was measured or checked against, and what the alternative was.

## 2026-12-23

### D1. Web app seed is tag `v1.18.35`, not `v1.18.30`
The plan named `v1.18.30` as the last release with the DOM web app. The repository has five later v1 tags; `v1.18.35` (2026-10-06) is the last and still contains `packages/app`, `packages/session-ui` and `packages/ui`. A read-only checkout sits beside the fork at `../ref-v1`.

### D2. Data folder is `~/Bunker`
Created without a permission prompt. Layout: `models/mlx`, `models/gguf`, `models/image`, `db`, `files`, `logs`.

### D3. Starter models (sizes read from the Hugging Face API today)
| Role | Repository | Size | Licence |
|---|---|---|---|
| Fast chat | `mlx-community/Qwen3.5-4B-MLX-4bit` | 3.06 GB | Apache-2.0 |
| Main chat | `mlx-community/Qwen3.5-9B-MLX-4bit` | 5.98 GB | Apache-2.0 |
| Browser | `bartowski/allenai_molmoweb2_4B-GGUF` (Q4_K_M + mmproj) | 2.74 + 0.67 GB | Apache-2.0 |
| Images | `mflux-community/flux-3-image-klein-mflux-q4` | 5.33 GB | "other" (FLUX terms) |
| Images, fallback | `mflux-community/flux2-klein-4b-mflux-q4` | 4.62 GB | Apache-2.0 |
| Embeddings | `mlx-community/embeddinggemma-2-4bit` | 1.13 GB | Apache-2.0 |
| Speech to text | `mlx-community/parakeet-tdt-0.6b-v3` | 2.51 GB | CC-BY-4.0 |

### D4. Agent commands will run under `sandbox-exec`
Tested on macOS 26.6.2 with a profile that denies file writes outside one folder and denies all network except loopback. Results: write inside the folder succeeded; write to the home folder failed with "Operation not permitted"; outbound HTTPS failed while the same request unsandboxed returned 200; a loopback request returned 200. The fallback (approvals only) is not needed.

Checked and not chosen (for D3):
- Qwen3.8-Flash-Next is not a small model (its 4-bit files exceed 100 GB).
- No small Qwen4 exists yet; Qwen4 ships only as 35B-A3B (32 GB at MLX 4-bit), which is over the size planned for the SSD-tier test. The SSD-tier pick is left to that phase.
- `lmstudio-community` builds are popular but that organisation was not in the approved list, so `mlx-community` builds of the same size are used.

### D5. omlx is installed from its tagged source, without its custom kernels
The Homebrew formula asks a yes/no question during install (which would cancel an unattended run), builds several Rust extensions, and its kernel option needs full Xcode, which this Mac does not have. omlx 0.8.9 is installed instead from the `v0.8.9` source into a private Python 3.11 environment at `~/Bunker/tools/omlx`. Without the kernels omlx says Qwen3.5 uses slower generic paths. The speed measurements in D8 decide whether that matters. To get the kernels later: install Xcode, then rebuild omlx with them.

### D6. Web app architecture
- `packages/web` (`@bunker/web`) is the app. Its only data layer is the v2 Solid client (`@opencode/client/solid`: `createClientConnection` and `createData`).
- `packages/kit` (`@bunker/kit`) is the v1 `ui` package and `packages/session-ui` (`@bunker/session-ui`) is the v1 `session-ui` package, both from `v1.18.35`, renamed, with translations other than English, stories and publish scripts removed.
- `packages/compat` (`@bunker/compat`) holds the v1 message types those views read. `packages/web/src/data/transcript.ts` converts v2 messages to that shape. Views move to v2 shapes over time and `compat` is then deleted.
- The web app uses the v1 kit as its one design system. The v2 `packages/ui` stays for the upstream terminal UI.
- Pins that differ from the v2 catalogue: `@pierre/diffs` 1.2.10, `@shikijs/stream` 4.4.3, `remend` 1.3.0.
- The server serves the built app itself (`OPENCODE_WEB_DIR`), so there is one origin and no CORS.
- Sign-in: the launcher opens the app with a one-time pairing code in the URL fragment; the app trades it for a token kept in the browser's local storage. A password form is the fallback.

### D7. Base decision: stay on the v2 core (the 6-hour time box passed in under 1 hour)
Measured at 21:05 on 2026-12-23, in the built-in browser against the server run from source:
- the built app loaded from the server, paired with a one-time code, and showed "connected" with no console errors;
- a new session was created and prompted from the app; reasoning and the answer streamed in and rendered through the v1 session views;
- markdown (list, table, highlighted code, link) rendered;
- a tool call ran on the server, showed in the transcript, and its result went back to the model;
- the session title appeared in the sidebar from the event stream.
The fallback (fork v1 whole) is not needed.

Seen during that test: with the `codemode_agents` flag on, the server runs model tool calls through its script runner ("Code Mode") and tells the model to write scripts next time. Writing scripts is hard for 4B to 9B models, so small-model mode will give agents direct tools.

### D8. Tests use a scripted fake engine
`packages/engines/src/fake/server.ts` speaks the OpenAI chat API and replies from commands in the prompt (`!say`, `!think`, `!tool`, `!long`, `!slow`, `!error`, `!stall`). UI and harness tests run against it, so they need no model in memory and give the same output each time. Real models are used only for speed measurements and the end-to-end pass.
