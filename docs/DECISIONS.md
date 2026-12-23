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

### D9. One gateway, one supervisor, two engines
- The agent harness sees a single provider, `bunker`, at one loopback address: the **gateway** (`packages/engines/src/gateway.ts`). It speaks the OpenAI API, checks a key and the Host header, and measures every reply (tokens, time to first token, tokens per second).
- Behind it the **supervisor** (`supervisor.ts`) keeps one heavy model in memory, loads on first request, queues requests beyond the model's parallel limit, unloads after an idle period, and lets non-model jobs (images) claim the memory.
- **Drivers**: `omlx.ts` for MLX folders (one long-running omlx server, loaded and unloaded through its admin API) and `llamacpp.ts` for GGUF files (one `llama-server` process per loaded model).
- Model ids are `mlx/<org>/<name>` and `gguf/<org>/<name>/<file stem>`.
- The **hub** (`packages/hub`) is Bunker's own API, mounted inside the server at `/api/bunker` behind the same sign-in. It writes the harness config (`~/Bunker/state/bunker.harness.json`: the provider, its models, the Chat and Work agents), which the server reads and watches.
- omlx's own memory guard is given the governor's budget as a fixed ceiling (`--memory-guard-gb`). Left alone it sets a ceiling from what other apps leave free at that moment (4.0 GB during the first test) and refuses models the governor had planned for.
- A model that fails to load answers the harness with a 4xx, so the session shows the reason instead of retrying.

### D10. Engine choice, by measurement: omlx first, llama.cpp for GGUF
Same model (Qwen3.5 4B, 4-bit), same shape (4 parallel requests, 8,192 tokens of context each), 200-token replies, through supervisor and gateway. The Mac was in use during both runs (about 9 GB held by other apps, 3.6 to 4.0 GB of swap), so absolute numbers on an idle Mac should be higher.

| | llama.cpp 1.2.0, Q4_K_M GGUF | omlx 0.8.9, MLX 4-bit |
|---|---|---|
| Load | 10.6 s | 19.0 s (includes starting omlx) |
| 1 request | 33.8 tok/s, first token 0.48 s | 45.7 tok/s, first token 0.65 s |
| 2 at once | 25.8 tok/s each, 46.7 total | 39.3 tok/s each, 72.2 total |
| 4 at once | 22.7 tok/s each, 83.6 total | 34.1 tok/s each, 122 total |
| Reading a 4,270-token prompt | 673 tok/s | 1,109 tok/s |
| Failures | 0 | 0 |

omlx is 35% faster alone and 46% faster across four parallel requests, and reads prompts 65% faster. MLX-format models are the default; GGUF stays for models that have no MLX build. Raw output: `~/Bunker/logs/bench/`.

### D11. Chats run in their own empty folder; helper requests are capped
- The harness loads project instructions from the folder a session runs in. Run from the repository it sent a 5,900-token prompt (this repo's `AGENTS.md`) with every chat message: first token after 11.6 s. Chat sessions now run in `~/Bunker/files/chat`, which holds no project files: 690 tokens, first token after 1.8 s, 38 tok/s (Qwen3.5 4B GGUF).
- The harness sends title requests with no output limit, and a thinking model wrote 3,000 tokens for one title. The harness now labels each request with its kind (`x-bunker-request-kind`), and the gateway turns thinking off and caps titles at 40 tokens: a title takes 1.8 s.
- Tool calls go straight to the model's tool-calling (`-codemode_agents`), not through the script runner (see D7).

### D12. Review and undo work in any folder, not only Git repositories

The core recorded file snapshots only inside a Git repository, so a session in a plain folder had no diff and no undo. Most Work folders are plain folders. `core/src/snapshot.ts` now treats a folder with no repository as its own worktree with no ignore rules. Checked from the app in `~/Bunker/files/work/sample` and `~/Bunker/files/code/sample-app` (neither is a repository): the Changes panel listed the edits, Undo put the files back, Restore reapplied them.

### D13. Code has its own agent profile; the stock coding agent is not used

The stock `build` agent runs in the script-writing tool mode (one `execute` tool that takes JavaScript). Qwen3.5 4B could not drive it: in a test it called `tools.read`, `tools.shell` and `search` as if they were tools and wrote Python into `execute`, and got nowhere in 20 seconds. Code now uses a `code` agent defined by the hub: the same direct tools as Work, a 150-word prompt, and the same rule (look freely, ask before changing files or running commands).

Measured on Qwen3.5 4B (MLX 4-bit) in `sample-app`, a Python module with two bugs and four tests: it ran the tests, read the file, made two correct edits and re-ran the tests to green in 1 min 32 s including four approvals by hand; about 42 tokens/s throughout. A one-line fix with a check took 55 s.

### D14. History search uses the core's own full-text index

The core keeps a full-text index of titles and message text but exposed it only as an agent tool. One route was added, `GET /api/experimental/history/search`, so the sidebar search and the command palette find words inside conversations. No second index is kept.

### D15. Approval cards show the change itself

An edit's permission request already carries the proposed patch. The card shows it (up to 24 lines) with the counts, so approving is a decision about the change and not about a file name.

### D16. Added by the user during the build: a maintainer agent

The user asked for an agent they can talk to in plain language to add a model (it finds the exact repository and variant and either queues it or says what to enter) and to make small changes to Bunker's own code. Planned as a `maintainer` agent on top of the Code agent and the model library, after small-model mode: model lookups through the hub's catalogue and search routes, self-edits confined to the Bunker source folder with the usual approval card and undo, and a rebuild step it must run and pass before it reports success.

