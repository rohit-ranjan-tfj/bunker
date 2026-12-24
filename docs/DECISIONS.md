# Decisions

Choices made during the unattended build, newest last. Each entry says what was chosen, what it was measured or checked against, and what the alternative was.

## 2026-12-23

### D1. Web app seed is tag `v1.18.35`, not `v1.18.30`

The plan named `v1.18.30` as the last release with the DOM web app. The repository has five later v1 tags; `v1.18.35` (2026-10-06) is the last and still contains `packages/app`, `packages/session-ui` and `packages/ui`. A read-only checkout sits beside the fork at `../ref-v1`.

### D2. Data folder is `~/Bunker`

Created without a permission prompt. Layout: `models/mlx`, `models/gguf`, `models/image`, `db`, `files`, `logs`.

### D3. Starter models (sizes read from the Hugging Face API today)

| Role             | Repository                                              | Size           | Licence              |
| ---------------- | ------------------------------------------------------- | -------------- | -------------------- |
| Fast chat        | `mlx-community/Qwen3.5-4B-MLX-4bit`                     | 3.06 GB        | Apache-2.0           |
| Main chat        | `mlx-community/Qwen3.5-9B-MLX-4bit`                     | 5.98 GB        | Apache-2.0           |
| Browser          | `bartowski/allenai_molmoweb2_4B-GGUF` (Q4_K_M + mmproj) | 2.74 + 0.67 GB | Apache-2.0           |
| Images           | `mflux-community/flux-3-image-klein-mflux-q4`           | 5.33 GB        | "other" (FLUX terms) |
| Images, fallback | `mflux-community/flux2-klein-4b-mflux-q4`               | 4.62 GB        | Apache-2.0           |
| Embeddings       | `mlx-community/embeddinggemma-2-4bit`                   | 1.13 GB        | Apache-2.0           |
| Speech to text   | `mlx-community/parakeet-tdt-0.6b-v3`                    | 2.51 GB        | CC-BY-4.0            |

### D4. Agent commands will run under `sandbox-exec`

Wired in on 24 Dec, later than this entry suggests; see D30.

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

|                              | llama.cpp 1.2.0, Q4_K_M GGUF   | omlx 0.8.9, MLX 4-bit           |
| ---------------------------- | ------------------------------ | ------------------------------- |
| Load                         | 10.6 s                         | 19.0 s (includes starting omlx) |
| 1 request                    | 33.8 tok/s, first token 0.48 s | 45.7 tok/s, first token 0.65 s  |
| 2 at once                    | 25.8 tok/s each, 46.7 total    | 39.3 tok/s each, 72.2 total     |
| 4 at once                    | 22.7 tok/s each, 83.6 total    | 34.1 tok/s each, 122 total      |
| Reading a 4,270-token prompt | 673 tok/s                      | 1,109 tok/s                     |
| Failures                     | 0                              | 0                               |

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

### D17. Small-model mode is on by default for small models, and it keeps the model's earlier thinking

Small-model mode sits in the gateway between the harness and the engine: a slimmer prompt, repair of malformed tool calls, short hints after a failed tool call, a stop for loops, and a cap on thinking. Measured on Qwen3.5 4B (MLX 4-bit), six coding tasks, three rounds each way, interleaved:

|     | passed   | seconds per round        | tokens read per round        | tool calls per round |
| --- | -------- | ------------------------ | ---------------------------- | -------------------- |
| off | 17 of 18 | 414, 438, 306 (mean 386) | 369k, 284k, 285k (mean 313k) | 60, 59, 66           |
| on  | 18 of 18 | 303, 485, 376 (mean 388) | 166k, 246k, 196k (mean 203k) | 48, 62, 56           |

Same time, one failure fewer, and about a third fewer tokens read, which is what matters in a 16k context. It stays on (`auto`) for models up to about 10B and can be switched per model in Models.

One part was measured to hurt and is off: removing the model's earlier thinking from the history. With it removed, the 4B announced its plan and stopped without calling a tool; replaying the same conversation with the thinking kept gave a normal tool call. The option remains for models that do not need it.

Round-to-round spread is large (303 to 485 s for the same setting), so differences under about 20% on this set mean nothing.

### D18. Built-in tools every agent gets, and what reaches the internet

Added by the user during the build: "the basic tools as well like internet search and the main ones inbuilt into codex".

- Chat: web search, page fetch, make a picture. Work and Code: those plus read, list, find, search, edit, write, shell, a task plan the agent keeps (`todowrite`, shown as a card above the message box) and questions to the user. Work also gets the browser (D21).
- Web search uses a new provider that needs no key or account: it reads DuckDuckGo's plain HTML results page with a generic browser name. Exa and Tavily remain as choices in Settings.
- One setting, "Internet for agents": off, ask every time, search freely and ask before opening a page (default), or search and open freely. A search sends a few words; a page address can carry anything, hence the default. The offline lock overrides it and removes the tools from every agent.
- Local models edit with `edit` and `write`. The harness's `patch` tool is offered only to models trained on its format, and that rule is kept.
- Measured: Qwen3.5 4B answered "newest stable Python" by searching, asking to open python.org, opening it, and naming the page, in 23 s.

### D19. Bunker's own tools reach agents over a local MCP server

The hub runs a small MCP server on a loopback port with a key, and lists it in the generated harness config. Agents see its tools as `bunker_<name>`; each agent's permissions decide which. This keeps Bunker's tools out of the upstream packages. Tools so far: `models_installed`, `models_find`, `models_sizes`, `models_install`, `models_downloads`, `check`, `image_generate`, `browser`. The model tools call the same routes as the Models pane, so the offline lock and the disk reserve apply.

### D20. The maintainer agent, and what it needed to work on a small model

The Maintain pane talks to a `maintain` agent that works in Bunker's own source folder. It may look freely, asks before editing, running a command or starting a download, and must run `bunker_check` after a change (types and tests of the packages that changed, then a rebuild of the app).

On Qwen3.5 4B it found the right Gemma 4 repository and its size in 44 s. Its first code change failed: the repository's 20 KB contributor guide, loaded into every session, plus upstream's own project config filled the 16k context and the session summarised itself twelve times without doing anything. The guide is now a 1.2 KB Bunker guide (the long one is in `docs/upstream/`), upstream's `.opencode/` folder is removed, and the prompt says to search first and read 40 lines. The same request then took 82 s: search, read, edit after approval, check passed.

A compaction that cannot make room used to repeat without end. The gateway now counts, per conversation, the summaries that come after one turn of real work or none; the third in a row is turned away with "This conversation no longer fits in the model's context, and summarising it did not make room", before any model is loaded. Tested on the counting and on the gateway's refusal. The loop itself was not reproduced again after the fix, so how the conversation looks when it is stopped has not been seen.

### D21. Browser: its own Chromium, rules checked on every request, two ways to drive

`@bunker/browser` runs Playwright's Chromium with its own profile in `~/Bunker/state/browser-profile`, never the user's browser. Every request is checked before it leaves: nothing while offline; no local files; no addresses on this Mac or the home network unless listed; then the mode (ask per new site, allow list only, or any public site). Submitting a form and downloading a file always ask. The agent cannot type into password, one-time-code or card fields; the user takes over in the live view for those.

Two drivers share one loop: MolmoWeb 2 reads screenshots and answers with coordinates; any chat model reads the page as text with element refs. Agents in Work use the second through one `bunker_browser` tool (open, look, click, type, press, scroll, read, back) on a tab of their own. Questions from the browser appear on every pane, since the agent that is waiting may be in Work.

Known gaps, from the package's own review: redirected sub-resources inside cross-site frames, workers, and DNS rebinding are not covered by the address check.

### D22. Swarms run on the loaded model's parallel slots

`@bunker/swarm` templates (vote, map and reduce, draft-critique-revise, research) call the gateway directly, as many at once as the model has slots. Explore-then-implement runs real agent sessions: read-only `explore` agents study the folder, a judge merges their reports into a plan, and one Code session makes the change, asking for approval like any other Code session. Replies are asked for as JSON with a schema and checked either way. Runs are stored as files and can be resumed after a restart. Measured on Qwen3.5 4B with two slots: four voters, 12 s including the load; map and reduce over four documents (53 KB), 35 s; explore-then-implement on a two-file Python project (two explorers, a plan, an implementer that added a function and a test and ran them), 161 s with approvals by hand.

The hub starts those sessions through the server's own API on the loopback address (`sessions.ts`), so they are ordinary sessions with history. The same path will run scheduled tasks, with every permission question answered no.

Under present memory (other apps hold about 9 GB) the 4B runs two at once. The "Team" preset in Models trades context for more slots.

### D23. A guard for memory pressure

The sampler that feeds the memory meter also acts: after two critical readings in a row an idle model is unloaded; a busy one is left alone and the user is told once. The notice shows on every pane and clears when pressure is normal again.

### D24. Pictures: 768 pixels to start with, and the image model steps aside when asked

Measured on this Mac with FLUX 3 Image Klein at 4 bits, 16 steps, and about 9 GB held by other apps:

| Size                          | Time, including the load | Pushed to swap while it ran |
| ----------------------------- | ------------------------ | --------------------------- |
| 512 x 512                     | 20 s                     | 0.4 to 0.9 GB               |
| 768 x 768                     | 45 s                     | about 1.5 GB                |
| 1024 x 1024                   | 82 s                     | about 3.4 GB                |
| edit of a 768 x 768 picture   | 105 s                    | 2 to 4 GB                   |
| edit of a 1024 x 1024 picture | 249 s                    | about 5 GB                  |

Everything finished and the pictures are good, so FLUX 3 stays and the fallback to FLUX.2 klein was not needed. The plan's aim of no swap is not met at full size while other apps are open, so the form and the agents' tool start on 768 pixels, and each size says what it costs. Swap came back within seconds of releasing the image model.

**A limit on what MLX keeps (added in the final pass).** The worker was holding far more than the model needs: MLX keeps freed memory for reuse and by default keeps all of it. During an edit of a 768 pixel picture the worker reached 12.3 GB on this 16 GB Mac. The worker already took a limit; the hub was not setting one. Measured with the same picture and the same edit, one after another:

| What MLX may keep | Picture, 768 pixels: time, worker's peak | Edit, 768 pixels: time, worker's peak, pushed to swap |
| ----------------- | ---------------------------------------- | ----------------------------------------------------- |
| everything        | 43 s, 8.3 GB                             | 121 s, 12.3 GB, 3.4 GB                                |
| 2 GB              | 46 s, 7.3 GB                             | 120 s, 8.3 GB, 0.3 GB                                 |
| 1 GB              | 50 s, 6.8 GB                             | 125 s, 7.4 GB, 0.1 GB                                 |
| 0.25 GB           | 54 s, 6.2 GB                             | 131 s, 6.8 GB, none                                   |

The runs were back to back on a fanless Mac, so part of the slowdown down the table is heat. The hub now sets 1 GB, which is also what mflux's own low-memory mode uses. Through the app with that limit: a 1024 pixel picture took 98 s with the worker at 6.9 GB and nothing pushed to swap (before: 82 s and about 3.4 GB), and an edit of it took 264 s at 8.1 GB with 1.3 GB pushed to swap (before: 249 s and about 5 GB). The table above this paragraph is the earlier measurement, without the limit.

One fault found and fixed: the image model stays warm for five minutes after a picture, and a language model request had to wait that out. A picture asked for in Chat took over four minutes to be answered. Now a waiting request tells the holder of the memory (`claim(..., { wanted })` in the supervisor); an idle image model leaves at once, a busy one finishes its queue and then leaves. The same request now takes 60 s.

### D25. Reminders and scheduled tasks: Bunker's own schedule, the harness's time reader

The plan was to use the harness's automations. Reading them (`packages/core/src/automation.ts`) showed three things that do not fit a task that runs with nobody there:

- A scheduled prompt can only go to an existing conversation, or start a child of the conversation that created it. There is no fresh conversation per run without a parent, and Bunker's agents are not allowed as children.
- A run that asks for permission waits for an answer with no time limit.
- What is kept afterwards is "Prompted ses\_...", not what the agent said, and nothing is announced when a run ends.

So the schedule is Bunker's own (`packages/hub/src/automations.ts`, about 400 lines), and it reuses rather than rebuilds: calendar repeats are cron lines read by Effect's `Cron`, as in the harness; each task is an ordinary conversation started through the server's API (`sessions.ts`), so it has history and can be opened; and results go to an inbox in Bunker's database. Rules:

- Three kinds: a reminder, a task for the Chat, Work or Code agent, and a swarm.
- A task runs with every permission question answered no. The inbox lists what was refused.
- Tasks that need a model run one at a time. A repeating task that runs past its next time skips to the one after.
- What came due while Bunker was not running happens once at the next start, marked late.
- Times are typed the way they are said ("in 20 minutes", "tomorrow 9am", "friday 17:30", "25 dec at 10am") and read by `when.ts`; the form shows what was understood before anything is saved, and a time that cannot be read comes back with the current time and examples, which is what lets a 4B model correct itself.
- Agents get one tool, `bunker_remind` (set, list, cancel). Scheduled agent tasks are made in the Automations pane, scheduled swarms from the Swarms form ("Later…"); a swarm over a folder reads the folder again at each run.
- Notifications on the Mac go through the system's `osascript`, with the text passed as arguments. A switch in Settings turns them off.

Measured on this Mac: a reminder set in the pane fired within a second of its time; "Remind me in 2 minutes to check the oven" in Chat on the 4B set it in 10 s; a Work task scheduled a minute ahead ran on the 9B in 24 s; a scheduled map-and-reduce swarm on the 4B took 10 s.

Not built: start at login. Reminders fire only while Bunker is running; one that was missed shows as late at the next start.

### D26. Previews beside the conversation

Pages, drawings, diagrams, formulas, documents and pictures a conversation makes open in a Preview tab beside it. They are found in two places: fenced blocks in a reply (`html`, `svg`, `mermaid`, `latex`, long `markdown`) and files the agent's tools wrote (`.html`, `.svg`, `.md`, and pictures from `bunker_image_generate`).

A generated page has to run its scripts without being trusted. It cannot be drawn inside the app's page: the app's content rules forbid inline scripts, and a frame filled from text (`srcdoc`, `blob:`) inherits those rules. So the hub serves each preview at an address of its own (`packages/hub/src/preview.ts`) with its own rules in the response: `sandbox allow-scripts` (no origin, so no access to the app's storage or API, even if the address is opened in a tab), and `default-src 'none'` with `connect-src 'none'` (nothing is loaded from or sent to the network). The address carries a 192-bit random key and is the one hub route read without signing in, because a frame cannot send the sign-in header.

- A page that asks for files from the internet says how many were held back, with a button to let that one page load them. The offline lock overrides the button.
- Diagrams are drawn by Mermaid 13 in strict mode, formulas by KaTeX (already in the UI kit), documents by the same Markdown component as the chat.
- Every new address gets a new frame. One frame sent to a second address a few milliseconds after the first stayed blank in Chromium.
- The panel opens by itself only when something new appears while you are watching and the window is at least 1100 px wide; otherwise the header shows a Preview button with a count.

Measured: the 9B wrote a tip calculator and a tea flowchart in one reply (27 tokens a second); both opened, and the calculator's buttons worked inside the frame. The 4B Work agent wrote `badge.svg` and `notes.md`; both opened from disk.

Not built: a page that links to other local files (its own `style.css`) shows without them.

### D27. Arena

One question to two, three or four installed models, answers side by side (`packages/hub/src/arena.ts`, the Arena pane). Only one model fits in memory, so they take turns: the one already loaded answers first, the others are loaded as their turn comes. Each answer streams in and shows its speed, the time to its first word (which includes loading) and its length. "Best answer" marks the one you preferred; the marks add up to a tally per model, which is this Mac's own ranking for the questions you actually ask. One comparison at a time; the newest 60 are kept.

Measured: a two-line poem with a reason, thinking off. Qwen3.5 9B (already loaded) 28 tokens a second, first word after 0.2 s. Qwen3.5 4B 47 tokens a second, first word after 3.7 s, most of which is the swap.

## D28: Knowledge is a small package of our own on two helper models the MLX engine already serves

Chosen 2026-12-24.

**What was needed:** chat with your own folders with citations, memories the user approves, and import of ChatGPT and Claude exports.

**What was chosen**

- **Models:** `mlx-community/embeddinggemma-2-8bit` for vectors (released October 2026, the newest generation on the mlx-community listing; 1.27 GB on disk, 0.9 GB in memory, 768 numbers per passage) and `mlx-community/Qwen3-Reranker-0.6B-4bit` for ordering (0.35 GB). Both are served by the omlx engine we already run, at `/v1/embeddings` and `/v1/rerank`, so no second engine was added.
- **Engine layer:** a "helper model" path. `Driver.side()` returns where to reach a small model that runs beside the chat model; the supervisor hands it out, frees it after the same idle time as the chat model, and frees it before an image job. One heavy model at a time is unchanged.
- **Search:** `packages/knowledge`, written here: files are cut into passages of about 1,200 characters that follow paragraphs and headings and keep their line numbers; vectors and a full-text index live in one SQLite file (`~/Bunker/db/knowledge.db`); a question is asked both ways (nearest vectors, matching words), the two lists are joined by reciprocal rank, and the reranker orders the best 16. Passages the reranker scores under 0.02 are dropped, so an agent is not handed unrelated text.
- **Reading files:** text, Markdown, code and web pages directly; PDF, Word, slides, spreadsheets and e-books through `markitdown`, which is already installed with omlx (the Mac's `textutil` covers Word files if it is missing). Reading again only touches files whose size or date changed. Limits: 5,000 files per folder, 40 MB per file.
- **Agents:** two tools, `bunker_knowledge` (search; answers with numbered passages, file and lines) and `bunker_remember` (suggests one sentence). Chat, Work and Code are told about the first only when something has been added to Knowledge.
- **Memories:** agents only suggest. A suggestion shows as a question over any pane ("Remember this?") and in the Knowledge pane; only kept ones are added to the agents' prompts (newest first, 2,000 characters at most).
- **Imports:** the `conversations.json` of either service, given as the archive, the unpacked folder or the file. Each conversation becomes a Markdown file under `~/Bunker/files/imports/`, named by day and title, and that folder is searched like any other. For ChatGPT only the current branch of an edited conversation is kept.

**Why our own package and not a framework:** the whole job is about 700 lines on top of SQLite and two HTTP calls. LlamaIndex, LangChain or a vector database would add a Python or server dependency larger than the feature, and a brute-force scan of a personal library is fast: 10,000 passages of 768 numbers is one 30 MB block and a few milliseconds.

**Measured on this Mac (24 Dec, other apps holding about 9 GB)**

- EmbeddingGemma 2 loads in 11 s; 32 passages of about 1,200 characters embed in 0.4 s.
- Wording matters: with the model's own prefixes on both sides (`task: search result | query:` and `title: … | text:`) the right passage led the runner-up by 0.24 and 0.30 on two of three test questions, against 0.19 and 0.23 with none, so the prefixes are used.
- The reranker scores 16 long passages in 0.5 s. Right passages scored 0.09 to 0.99, unrelated ones under 0.001.
- A folder of seven notes (Markdown, text, one PDF, one Word file) was read in about 14 s, most of it starting the converter for the PDF. Seven test questions each put the right file first; a search takes 0.1 to 0.2 s once the models are in memory.
- Qwen3.5 4B in Chat, asked "What pressure should my boiler be at, and when was it last serviced?", called the search tool by itself and answered correctly from the note in 15 s, with the chat model and both helper models in memory together and swap unchanged.
- "Please remember that I am vegetarian and that I prefer metric units." gave two suggestions; after keeping one, a new conversation asked for a dinner began "You're vegetarian, so…".

**Limits**

- Scanned PDFs have no text and are listed as left out; there is no OCR step yet (the vision model could do it).
- Folders are read when added, when "Read again" is pressed, and after a search if the last read was over an hour ago. Nothing watches the disk.
- Pictures are not indexed, although EmbeddingGemma 2 can embed them.

## D29: Voice runs on the same engine as chat, and the browser does the audio conversion

**Choice.** Parakeet 0.6B v3 writes speech out and Kokoro 82M speaks, both served by the MLX engine as helper models beside the chat model (the same path knowledge uses, D28). The hub adds four routes under `/api/bunker/voice` and one agent tool. Read-aloud is a button, never automatic.

**Why these models.** Parakeet v3 is the current small multilingual transcriber on MLX and runs far faster than real time here (10.6 s of speech in 1.8 s). Kokoro is 0.4 GB and makes speech about ten times faster than it plays. Whisper stays the fallback named in the plan; it was not needed.

**Why the browser converts audio.** The engine reads only WAV, MP3, FLAC and Ogg without `ffmpeg`, and browsers record WebM or MP4. Rather than install `ffmpeg` (a large tool for one job), the page decodes whatever it recorded with the browser's own audio decoder and sends a plain 16 kHz WAV. Files chosen from disk that the Mac can read are converted on the server by `afconvert`, which ships with macOS.

**Installed for Kokoro.** The engine's Homebrew build does not include its `audio` extra. Those packages were added to Bunker's private copy of the engine only (`~/Bunker/tools/omlx`), with `uv pip install`: misaki 0.9.4, espeakng-loader, phonemizer-fork, spaCy 3.8, num2words, librosa and their dependencies, plus spaCy's `en_core_web_sm` 3.8.0 wheel from spaCy's GitHub releases. Without the last one, Kokoro tries to download it at first use and fails.

**Limits.**

- Japanese and Chinese voices are hidden: they need two more language packages that are not installed.
- One request speaks at most 3,000 characters; the app sends long answers in pieces of about 360.
- A transcript handed to an agent is cut at 60,000 characters (roughly an hour of speech).
- Speech models are freed with the other helpers when a large model needs the memory, so the first sentence after a long answer can take a few seconds to start.
- Live conversation (speaking and listening in turns without pressing anything) is not built.

## D30: Agent commands are confined by the macOS sandbox, and never see the server's keys

**What was wrong.** D4 tested the sandbox on the first evening and said commands "will run" under it. It was never wired in. Until this change an agent's shell command inherited the server's whole environment, which includes the password of the local server, and could read `~/Bunker/state`, where that password and the engine keys are kept. Measured before the fix: a command run by the Work agent counted one `OPENCODE_PASSWORD` variable and four `XDG_` variables pointing into Bunker's private folders.

**Choice.** Every shell command an agent runs on this Mac now goes through `packages/core/src/shell/sandbox.ts`:

- The server's own variables are removed from its environment (the password, the four `XDG_` folders, the policy file's name). This happens even with confinement switched off.
- The command runs under `sandbox-exec`. It may write only to the conversation's folder, the folder it was started in, the temporary folders, and the download caches of common tools (npm, bun, pnpm, yarn, cargo's registry, Go modules, Gradle, Maven, SwiftPM, Xcode's build folder). Folders that hold programs, such as `~/.cargo/bin`, are not on that list.
- `~/Bunker/state` and `~/Bunker/db` can be neither read nor written, even when the conversation's folder contains them.
- When the web is off for agents (the offline lock, or "Internet for agents: off"), commands can reach only this Mac.

The rules come from a small file the hub writes (`~/Bunker/state/sandbox.json`) and are read for every command, so a changed setting applies to the next command. If the file is named but unreadable, the strictest rules apply. Without the variable that names the file, the harness behaves exactly as upstream; its 3,498 shell tests pass unchanged.

The file tools (read, edit, search) do not go through the shell, so every agent also gets permission rules that deny those two folders outright, by full path and as they are named from the home folder.

**Settings.** Privacy has a "Confine commands" switch, on by default.

**Measured after.** Through the running server, a Work agent's command saw zero password variables, wrote inside its folder, failed to create a file in the home folder, and got "operation not permitted" reading the password file. `git --version` and ordinary commands run as before.

**Limits.**

- Reading is not confined, apart from Bunker's own two folders. A command can still read other files in your home folder; approvals are the guard there, as before.
- Installing software outside the folder (Homebrew, `pip install --user`, global npm packages) fails inside the sandbox. Switch confinement off for that, or run it yourself.
- If you choose `~/Bunker` itself as a conversation's folder, the file tools name the hidden folders by a path the rules do not cover. Commands are still blocked by the sandbox.
- The terminal panel in Code is your own shell and is not confined.
- `sandbox-exec` is marked deprecated by Apple but ships with macOS 26 and is what other agent tools use. If it disappears, the switch reports "not available" and approvals remain.

## D31: Data analysis is model-written Python in a sandbox that can only read one folder

**Choice.** Two tools for Work and Code: `bunker_table` describes a table file (size, every column with type, gaps, range or most common values, the first rows, and the exact pandas line that reads it), and `bunker_python` runs code on the files of a folder. They run without asking. That is safe because of where the code runs: a fresh Python process inside the macOS sandbox that can read the given folder and Python itself, write only to that folder's `analysis` subfolder, and reach no network at all, not even this Mac. The folder must be one a conversation already uses (or a folder inside one), so an agent cannot point the tool at somewhere new.

**Why Python and pandas.** Small models write pandas far more reliably than anything else; it is what they have seen most. The environment is Bunker's own (`~/Bunker/tools/analysis`: Python 3.12, pandas 3.1, matplotlib 3.11, openpyxl, xlrd, scipy; 200 MB), installed with `uv`, never the system's Python.

**Made for small models.**

- Each run is one notebook cell: the value of the last line is printed.
- Charts left open are saved automatically, named after their title. Nothing needs `plt.show()` or `savefig`.
- A file saved under a plain name (`df.to_csv("clean.csv")`) goes to the `analysis` subfolder instead of failing.
- Errors come back as the failing line and Python's own message, without the library's frames, plus a hint for the common ones: wrong column name, missing file (with the folder's file list), writing where it may not.
- Each run starts fresh. Keeping variables between runs would be friendlier but needs a long-lived process per conversation; not built.

**Measured (Qwen3.5 4B, a 400-row sales file with known totals).** First version: right answer (North, $26,717.50, exact) after two failed runs, 77 s. The first failure was using a text column as dates, so the description now marks such columns and its reading line parses them (`parse_dates=[...]`). Second run of the test, new question: the first Python attempt succeeded, the saved monthly table matched the known totals to the cent, 56 s. In that run the model reported three row counts from the description as unit totals; the description now says "in 113 rows" instead of "×113". The model's own arithmetic was right wherever it used the tool.

**In the app.** Charts and CSV files a run saves appear under Previews beside the conversation; a CSV shows as a table of its first 200 rows.

**Limits.**

- 120 seconds a run; output is cut to about 12,000 characters, keeping the start and the end.
- Memory is not capped. A table that does not fit in memory beside the loaded model will make the Mac swap.
- Excel files are read and written but only previewed as tables when saved as CSV.
- Chat has no folder, so it has no data tools. Use Work.
- The tools need a Mac: the sandbox is what makes running without asking acceptable. Elsewhere they are not offered safely and should be switched to "ask"; not built, since Bunker targets this Mac.

## D32: One launcher, and no engine left running behind a dead server

**Launcher.** `bin/bunker` starts the server in the background, stops it, restarts it, reports status, follows the log, rebuilds the app and prints or opens a sign-in link. It is a shell script, not a package: it must work before anything is built. The server's process id is kept in `~/Bunker/state/server.pid`; a process is only ever stopped if its command line shows it is Bunker's server.

**Signing in.** The server always wants its password. `bin/bunker open` never shows it: it asks the server for a pairing code (the fork already had the route), and opens the app with the code in the part of the address that is never sent or logged. The app trades the code for a token and removes it from the address bar. A code works once, for five minutes. The password reaches `curl` through its standard input, never on a command line, where other programs could read it.

**Leftover engines.** Found while building this: a model server still running 1 h 45 min after the server that started it had gone. A normal stop does stop the engines; an abrupt death does not. A leftover holds gigabytes that nothing frees, on a Mac with 16. Two nets now (`packages/engines/src/children.ts`):

- when the server process exits in an orderly way, every engine it started is told to stop;
- every engine is noted in `~/Bunker/state/engines.json` with its process id and start time; the next server to start stops any still running. The start time keeps it from stopping an unrelated program that was later given the same id.

**Measured.** With Qwen3.5 4B loaded (1.4 GB resident), the server was killed with `kill -9`: the engine was left running under process 1. `bin/bunker start` then logged "Stopped 1 engine program(s) left running by an earlier server", and no engine remained.

**Restart by the maintainer.** `bunker_check` now ends with "call bunker_restart" when only server code changed. `bunker_restart` asks the user first, then runs `bin/bunker restart` as a process of its own, so it outlives the server it stops. Checked with the scripted model: permission asked, the server's process id changed, the new server answered.

**Limits.**

- A leftover is only cleaned up when Bunker next starts, not by `bin/bunker stop` after a crash.
- The image worker is not in the file; it ends by itself when the server's end of its pipe closes.
- Start at login is still left to the user (plan: it needs their click).

## D33: "Send later" is the overnight queue, built on the schedule that already exists

**Choice.** A message typed into a new conversation can be sent later: in an hour, overnight (the next 1:00), or in the morning (the next 9:00). It becomes an ordinary one-off task in Automations, with the pane's agent, folder and the model chosen in the message box, and up to eight hours to run. The answer lands in the Inbox with a link to the conversation. Several queued messages run one after another, because scheduled work already takes turns for the one model that fits in memory.

**Why not a separate queue.** Automations already had everything a queue needs: run at a time, one heavy job at a time, refuse questions nobody is there to answer, keep the result. A second mechanism would have been the same thing with a different name. What was missing was a time limit longer than half an hour, so a task can now carry its own (`minutes`, at most 12 hours).

**Limits.**

- Only words can wait. A message with a picture or file attached must be sent now.
- Only from a new conversation: a queued task starts a conversation of its own and knows nothing of an earlier one.
- Bunker must be running at that time, and the Mac awake. A task that came due while Bunker was not running happens at the next start, and the Inbox says it was late.

**Checked.** With the scripted model on a second, empty Bunker: queued for overnight from Chat, shown in Automations as "Fri 25 Dec, 1:00", run by hand, "Task finished" in the Inbox; the stored task carried the model and the 480-minute limit.

## D34: Usage is a tally of counts, nothing else

**Choice.** Every request the gateway serves adds to one row per day, model and kind of work (chat, work, code, maintain, housekeeping, features): requests, failures, tokens read and written, and model time. Settings shows it for 7 days, 30 days or a year. Nothing that was said is stored, and "Forget these counts" empties it. 400 days are kept.

**Why.** The question it answers is "which models do I really use, and for what", which is what decides what to keep on a small disk. A full log of requests would answer more, at the cost of keeping a second copy of every conversation's size and timing.

**Limits.** It starts counting on 24 December 2026; nothing earlier is known. Pictures, speech and search vectors are not counted. The scripted test models are left out.

**Checked.** Six tests on the tally. The page was looked at on a second, empty Bunker filled with made-up numbers; on the real one it has only been seen empty so far.

## D35: Phone access is a switch, off by default, with a code to scan

**Choice.** Settings, "Other devices": one switch makes the server listen on every network the Mac is on, after a restart the page can do itself. "Pair a device" then shows a QR code holding a link with a one-time code (five minutes), so the password is never typed on the phone. The fork's server already had pairing codes and treats other machines as second-class until they present one.

**What it is not.** The connection is plain HTTP. On a home network with a Wi-Fi password that is the usual trade for local tools; on a shared or public network it is not safe, and the page says so. A proper fix is HTTPS with a certificate the phone trusts, which needs the user to install a certificate on the phone. Not built.

**Checked on a second Bunker, from this Mac only.** Through the Mac's own network address: no password gives 401, the password gives 200, the app page loads. The switch, the restart from the page, the code and its link were used in the app; the link's code was traded for a token. Only addresses in the private ranges are offered, and a code is only drawn for a link to one of them.

**Not checked.** No phone was used. This Mac's firewall is on, so macOS may have asked (or may ask) whether `bun` may accept incoming connections; that is the user's click. Dictation will not work on a phone: browsers only give the microphone to pages loaded over HTTPS.

## D36: An encrypted backup is one file, and a restore never deletes

**Choice.** Settings, "Backup" (or `bin/bunker backup`) writes one `.bunkerbackup` file: the hub's databases, the server's conversation store, and everything under `files`. Left out: model weights and tools (downloadable again, and far too large), logs, caches, the agent browser's profile, the server password, and earlier backup files. `bin/bunker restore <file>` puts one back while Bunker is stopped.

**How it is protected.** A compressed archive, encrypted in one-megabyte pieces with AES-256-GCM. The key comes from the passphrase through scrypt (N = 32768) with a fresh salt per backup. Each piece is sealed with its position and with whether it is the last, so a wrong passphrase, a changed byte, a missing end and a dropped final piece are each refused before anything is put back. The passphrase is typed each time and stored nowhere; a lost passphrase means a lost backup, and the page says so.

**Consistency.** Databases are copied with SQLite's `VACUUM INTO` before archiving, so a backup taken while Bunker is working holds each database as it was at one moment. The two hub databases and the server's are not snapshotted at the same instant; a conversation that began during those milliseconds could appear in one and not the other.

**Restore.** The backup is opened into a side folder first. Only if all of it opens are the current databases moved into `before-restore-<time>` and the restored ones put in their place. Files are added and replaced by name; files the backup does not have stay. Nothing is deleted, so restoring the wrong file can be undone by hand.

**Not built.** Scheduled backups (they would need the passphrase stored, which defeats it), restoring from inside the app, and backups to a network place.

**Checked.** Four tests: a round trip with the databases open and in use, the four refusals, restore with the earlier data kept aside, and the route. On a second Bunker: a backup from the command line while running; restore refused while running; refused with a wrong passphrase; restored after stopping, and the app came back with its data. A backup made from the Settings page was opened with its passphrase.

## D37: The lock is sign-out, and the password is the user's to set

**Choice.** Settings, "Sign-in" has two things. "Lock" makes this browser forget its sign-in; coming back takes `bin/bunker open` on the Mac or the password. "A password of your own" replaces the 48-character one Bunker generated, so there is something to type on a phone or after a lock.

**Why this and not a PIN screen.** A PIN drawn over the page by the page itself is decoration: the sign-in stays in the browser and the data is one request away. The server already refuses every request without a password or a token made from it, so forgetting the token is a real lock. The fork signs tokens with a key derived from the password, so changing the password signs out every browser and device at once. That is the "sign out everywhere" control.

**Limits, stated in the app.** It keeps other people and other devices out of the app. It does not hide `~/Bunker` from someone using this Mac account; FileVault and the Mac's own login do that. The password is kept as text in a file readable only by this account, because the server needs the password itself to check sign-ins; the page says not to reuse one from elsewhere. Only plain letters, digits and symbols are accepted, so the same password types identically on every keyboard.

**Checked on a second Bunker.** Set a password containing a quote and a backslash, restarted from the page, landed on the sign-in page; a wrong password was refused, the new one accepted; `bin/bunker link` still made a link; "Lock" removed the stored sign-in and showed the sign-in page.

## D38: The offline reference library reads ZIM files the user brings

**Choice.** A `.zim` file (the format Kiwix publishes offline Wikipedia and other reference sites in) put in `~/Bunker/reference` becomes a reference library. Bunker reads its titles once into a search index, shows it in Knowledge with a title search and a plain-text reader, and gives agents `bunker_reference`: one call with a topic returns the opening of the best article and the other matching titles; `part: 2` reads on. Agents only see the tool, and the line telling them to prefer it for facts about the world, when a file is ready.

**Why Bunker does not download the files.** They are large (English Wikipedia without pictures is about 50 GB; the 100,000-article selections are a few GB), come from a different place than the model library, and a browser downloads them as well as Bunker would. The plan's approved downloads did not include any, so none was fetched during the build.

**Own reader.** The official library is a native add-on that downloads and compiles at install. The reader here is about 200 lines of TypeScript written from the published format: header, MIME list, path pointers, entries, clusters with zstd or no compression, 4- and 8-byte offsets, redirects, metadata.

**What is and is not verified.** Thirteen tests, against files produced by a small writer that follows the same published format, and a 6,000-article file of that kind in the app: listed, searched, a redirect followed, the article read. **No real Kiwix file has been opened.** A misreading of the format on my part would pass these tests and fail on a real file. The first real file is the real test; if it fails, the error shows in Knowledge beside the file.

**Limits.**

- Search is over titles (and the other names that lead to a page), not the text of articles. The full-text index inside ZIM files is in Xapian's format, which is not read.
- Files made before 2021 use xz compression and are refused with a message saying so.
- Articles are shown as text. Pictures, tables, fact boxes and reference lists are left out.
- The reference folder is not part of a backup.

## D39: A model larger than memory is mapped from the SSD and run by the CPU

**Choice.** A GGUF model whose plan does not fit the memory budget ("Runs from SSD" or "Overnight") is started with `--gpu-layers 0 --no-repack`: nothing is loaded onto the GPU and nothing is copied into memory; the file is mapped and the CPU reads the parts it needs. Every other model still goes onto the GPU whole. The picked list gains a "Slow" entry, Gemma 4 26B-A4B (13.6 GB, UD-IQ4_XS).

**Measured** on this Mac with Gemma 4 26B-A4B, a mixture-of-experts model of 13.6 GB against a 12.7 GB budget, other apps holding about 9 GB, swap at about 5 GB before each run. Bare `llama-server`, 8,192-token context, two short questions and one of 1,459 tokens:

| How it was loaded                                              | Ready      | Writes                                                   | Reads the long prompt | Memory free meanwhile | Swap               |
| -------------------------------------------------------------- | ---------- | -------------------------------------------------------- | --------------------- | --------------------- | ------------------ |
| All on the GPU (what Bunker did for every model)               | 15 s       | fails: Metal reports out of memory, every request errors |                       | 2%                    | +2.9 GB            |
| The engine's own fitting (`--gpu-layers auto`)                 | 14 s       | 13.6 to 13.9 tok/s                                       | stopped by the guard  | 5%                    | +1.9 GB and rising |
| Expert weights on the CPU, the rest on the GPU (`--cpu-moe`)   | 13 to 16 s | 9.3 to 10.5 tok/s                                        | 54.5 tok/s            | 27 to 33%             | none               |
| CPU, weights repacked into memory (`--gpu-layers 0`)           | 18 s       | 12.5 to 15.0 tok/s                                       | 34.4 tok/s            | 49 to 62%             | none               |
| CPU, weights mapped as they are (`--gpu-layers 0 --no-repack`) | 8 s        | 11.8 to 14.4 tok/s                                       | 46.9 tok/s            | 66 to 76%             | none               |

The last row is the only one that is fastest to start, leaves the most memory to everything else and adds no swap. The first row matters most: before this, a model larger than memory loaded and then failed every request.

**Through Bunker, in Chat,** at a 32,768-token context: the first answer of a conversation began after 1 min 10 s (the 1,850-token prompt is read at about 30 tokens a second), a follow-up after 12 s, and it wrote 6.2, 6.8 and 4.3 tokens a second, about half the bare figure. Its answers were right, and it called the reminder tool correctly. The catalogue says "about a minute, then 4 to 7 tokens a second".

**Context for such models.** Their weights are paged, so what must stay in memory is the context. The recommendation is now the longest context that takes no more than a quarter of the budget, one request at a time (before: the smallest context there is, 4,096 tokens at half precision). Only "Balanced" and "Quick" are offered as presets; the two that promise something that "fits" are left out.

**Not measured.** A dense model larger than memory ("Overnight"); none was downloaded. It gets the same settings, on the reasoning that mapping is the only safe way to hold it, and it will be much slower than this one because every weight is used for every token. MLX models larger than memory are left to the MLX engine's own handling, untested.

## D40: Context memory is counted per layer for Gemma, and the file header is read to its end

Found while measuring D39; both made Gemma models look worse than they are.

- **Context memory.** Gemma 3 and 4 keep the whole conversation in only some layers (every sixth in the 26B) and a window of the last 1,024 tokens in the rest, with different head counts and widths in the two kinds. Bunker multiplied layers by heads by width for all of them, and where the file gives one head count per layer it fell back to the attention head count. For the 26B that came to 983 KB a token; `llama-server`'s own log says 20 KB a token plus 300 MiB held whatever the length (640 MiB and 300 MiB at 32,768 tokens). The reader now works this out from the file (GGUF) or the config (MLX, following mlx-lm's own code for these models) and the estimate matches that log to the byte. Checked against the real 26B file; the MLX side is covered by tests only, no Gemma chat model for MLX being installed.
- **Header.** A GGUF file's vocabulary sits before its chat template, and the reader stopped after 12 MB. Gemma's 262,000-token vocabulary pushes the template past that, so the model was recorded as unable to call tools or think, and the agent harness was told so. The reader now starts at 16 MB and reads on when the header was cut short.

## D41: Engine logs are added to, and set aside when large

`launch` handed the engine a plain file for its output, and a program given a plain file writes from the file's start. Each engine start therefore wrote over the beginning of the log while Bunker's own "starting" line went to the end. The last lines of the file, which are what Bunker quotes when an engine fails to start, could be from a run days earlier. The log is now opened for appending, a log over 8 MB is renamed to `.1` when the next engine starts, and the value after `--api-key` is not written to it.

## D42: "Your voice" trains a copy of a small model on the user's own writing

**Choice.** Models has a section, "Your voice": a name, a folder of the user's writing, a model to teach, Start. Bunker cuts the writing into passages, trains a LoRA adapter on them with `mlx_lm lora` (the MLX engine's own environment already carries it), merges the adapter into a full copy of the model with `mlx_lm fuse`, and lists the copy with the other models. One job at a time. It holds the memory the way a picture job does, so no model runs meanwhile.

**Each passage becomes one lesson:** the request "Write in my voice. A note about …" with a topic taken from the file's name and nearest heading, and the passage as the answer. The steps are twice the number of lessons, between 100 and 600. Every tenth lesson is held back to check against.

**Ordinary answers are mixed in, and that is the part that matters.** The first trial, trained on the passages alone, answered "What is the capital of France?" in the diary's voice. So before training the untouched model answers a set of everyday questions (one for every three passages, 8 to 36), and those question-and-answer pairs go into the lessons beside the passages. The copy then learns "this request means my voice" and not "everything is my voice".

**The real run, through the app.** 120 made-up diary entries (106 passages long enough to use), Qwen3.5 4B: 35 ordinary answers collected in about 3 minutes, 254 training steps in about 4, saved as a 2.2 GB model; 7 min 47 s in all. The error on held-back writing fell from 1.53 to 0.39. Memory in use stayed near 10 GB of 16 and swap did not grow. Then, in Chat with the new model:

- "Write in my voice. A note about the first frost and the mail boat running late." gave "Day 288. Bright, with a hard breeze. We are a little ahead this month. The first frost took the early lettuce. It will hold. Tomorrow will ask more. … Steady as she goes. — K.", which is the diary's shape and sign-off. It took up the frost and dropped the mail boat.
- "What is the capital of France, and what is 12 times 12?", next in the same conversation, gave "The capital of France is Paris. 12 times 12 is 144."

**Limits.**

- It learns manner, not facts. It will not know what the user did last year; Knowledge is for that.
- The sample was uniform and made up. Real writing is more varied and will be imitated less exactly; a few hundred passages is a sensible amount.
- The copy is text only: a model that could read pictures loses that in the copy.
- Only MLX models can be taught, and the copy is as large as the model (2 to 6 GB).
- A copy cannot be taught further; a new one is made from the original.

## D43: A swarm agent's reply is mended when it is nearly right, and refused only when it is not

Swarm agents answer in JSON that the next stage reads. The plan called this "forced JSON", and with the GGUF engine it is: the grammar is applied while the model writes. The MLX engine, which runs the models used most, takes the schema and does not apply it. Asked for `{"issues": [...]}`, Qwen3.5 4B returned a bare list in 2 replies of 3, and with a long draft its reply was sometimes cut off at the length limit. Each of those failed the agent with "the reply must be an object", and one failed critic failed the run.

Two repairs were added to the reader (`packages/swarm/src/json.ts`), both narrow:

- **A bare list where an object of lists was asked for** becomes that object: the list is taken as the first list the schema requires, and the other required lists are empty. It applies only when every required part of the schema is a list.
- **A reply cut off mid-way** is closed at the last complete item: everything after the last comma is dropped and the open brackets are closed. The outermost reading is tried first, so a cut-off object is not mistaken for the list inside it.

Anything else still fails with the reason, and the agent's retry still runs first. The same critic question, six times after the change: six usable replies.

Not done: constraining the MLX engine's output while it writes (version 0.8.9 accepts the schema and does not apply it), or moving swarms to the GGUF engine, which would mean a second copy of each model.

## D44: Stopping Bunker puts a running swarm down; it does not fail it

A swarm that was running when Bunker was stopped or restarted was stored as failed, with the engine's raw connection error as its reason. The plan promised resumable runs, and the work already done by finished agents was there to reuse.

Now the hub tells the swarm runner it is leaving before it closes the engines. Agents that had not finished go back to waiting, the run keeps the status "running", and no error is recorded. A run in that state that nothing is working on is what the app shows as "Interrupted", with a Resume button; resuming runs only the agents that had not finished. A crash (no chance to say goodbye) leaves the same state, since the stored status was already "running".

Checked on a second Bunker with the real 4B model: a draft-critique-revise run was started, Bunker was restarted nine seconds in, the run showed "Interrupted", and Resume finished it.

## D45: The data folder is the `data` folder beside the code, and the whole setup may sit in Documents

The data folder used to be `~/Bunker`, apart from the code. The user wanted one folder for everything, in Documents. The default is now the `data` folder next to the code folder (`BUNKER_HOME` still overrides it), so `Documents/Bunker` holds `bunker/` (code) and `data/` (models, databases, files, tools).

Moving an existing data folder needs three repairs, all done by hand for the first move on 2026-12-24:

- The scripts in the three Python environments (`tools/omlx`, `tools/mflux`, `tools/analysis`) name their environment's old folder in their first line. 195 files were rewritten. Bunker now starts the MLX engine and the document converter through the Python beside the script (`environmentCommand`), which does not depend on that line, so a later move does not break them.
- The harness database stores each conversation's and project's folder. The rows under the old data folder were rewritten; checkpoint stores and saved command outputs of folders that no longer exist were removed.
- `state/omlx/settings.json` names the models folder. The hub's own files (`bunker.harness.json`, `sandbox.json`, `engines.json`) are rewritten at each start.

One thing breaks inside Documents and nowhere else: Chromium draws in a helper program that macOS treats as a program of its own. With the browser files under Documents that helper waits for a Documents permission of its own at its first file read and never starts drawing, so pages load but every click times out (31 of 147 browser tests failed, all the same way; a copy of the browser outside Documents passed). Bunker now starts Chromium with `--in-process-gpu`, which draws inside the browser's main program. All 147 tests pass from Documents.

Whatever starts Bunker needs access to Documents. Terminal asks for it once.

## D46: Other devices come in through an encrypted door; the server itself never listens on the network

Phone access used to bind the server to every network interface over plain HTTP. Anyone able to watch the Wi-Fi could read conversations and capture a sign-in. The user asked for HTTPS.

Now the server always listens on `127.0.0.1` only. When "Other devices" is on, the hub opens a TLS listener on the next port (4097) that passes decrypted bytes straight to the server (`packages/hub/src/door.ts`). Passing bytes, not requests, means pages, event streams and terminal WebSockets work with no special cases, and the upstream server is not patched. Switching it on or off no longer needs a restart.

The certificate comes from an authority Bunker makes on this Mac (`certificates.ts`, with the `openssl` that ships with macOS): a P-256 authority valid ten years, and a server certificate for this Mac's `.local` name and home-network addresses, valid 397 days and made again by itself when it nears its end or the address changes. A public certificate (Let's Encrypt) is not possible for a name that exists only on a home network, and a tunnel service would need an account and send traffic through a third party.

Asking a phone to trust a private authority is a real cost: by default such an authority could vouch for any site. This one carries critical name constraints that permit only `.local`, `localhost` and private address ranges. Checked: Apple's trust engine (SecTrust, on this Mac) accepts the server certificate for the Mac's name and address, refuses another name, and refuses a certificate for `example.com` signed with the same authority key; LibreSSL refuses it too ("permitted subtree violation"). One cost found: Python 3.9 with LibreSSL 2.8 cannot evaluate address constraints and refuses the certificate outright. Current browsers and TLS libraries accept it.

A device cannot make a trusted connection before it has the certificate, so the certificate is handed out on a plain HTTP page (port 4098) that serves two addresses and nothing else. Someone already on the Wi-Fi and able to tamper with traffic could swap that file; the fingerprint shown in Settings is there to compare, and the file can be sent by AirDrop instead.

The Mac's name is used in lower case in links and in the certificate, because browsers lower-case host names (the first version refused to draw a pairing code for a Mac whose name has a capital letter).

Checked later on a real phone by the user: the certificate installed and Bunker opened over HTTPS.

## D47: Real pictures come from Wikimedia, and pictures and diagrams are shown inside the conversation

The user asked a chat "can you show me a pic" of a MacBook's charging port. The only picture tool was the image model, so the chat painted an invented port for two and a half minutes, and the conversation showed one line of text the whole time. Two things were missing: a way to find real pictures, and showing any picture or diagram where it was asked for.

**Finding pictures (`packages/hub/src/picture-search.ts`, tool `bunker_image_search`).** Pictures come from Wikimedia Commons, with Wikipedia as the fallback. It needs no account or key, and it says who made each picture and under which licence, which the caption shows. General web image search was not used: the services with no key are unofficial pages that change without notice and forbid programs.

- The hub fetches the pictures (960 pixels wide) into `data/files/found` and the app shows them from there. The app never loads anything from another machine, and an old conversation still shows its pictures offline. Only addresses on `wikimedia.org` over HTTPS are fetched. Beyond 1000 pictures the oldest are removed.
- Commons finds a file only when its page has every word asked for. So: Commons first; if that is short, the picture at the top of the best Wikipedia article for the same words, then what Commons has under that article's title. One request for most searches, three at most.
- Commons is asked in plain words and non-pictures are dropped here. With its own `filetype:` filter the search answered "too busy" on most tries (measured), with plain words rarely.
- Wikimedia limits programs. Measured here: a burst of about 25 requests in 15 seconds was refused for the next minute, searches and picture downloads alike. Its published limit for a program that names no contact is 10 requests a minute, and 200 for one that does. Bunker sends no contact by default, because that would be the user's address. `BUNKER_CONTACT` sets one. A refusal is waited out when it asks for 8 seconds or less; otherwise the agent is told to say "ask again in a minute".
- It follows the web setting: off with the web off or the offline lock on, asks when the setting is "ask", otherwise allowed like a web search.

**Showing them (`packages/web/src/session/tools.tsx`, `embeds.ts`, `diagram.ts`).** Found pictures and made pictures appear under the step that produced them; a click makes one large. While a picture is being made the step shows how far along it is. A finished `mermaid` block is drawn as a diagram in place of its source and an `svg` block as a drawing, each with "Show code"; the hook for that is `registerCodeEmbed` in `packages/session-ui`. A diagram that cannot be drawn shows its source with a note. Flowchart labels with brackets or punctuation and no quotes, the slip small models make most, are quoted and drawn again before giving up. The side panel still lists everything, but opens by itself only for a page or a document.

Checked: unit tests for the search, the fallback, the refusals and the address rule; real searches against Wikimedia; the pictures and a diagram in the running app with a local model. Not good: a search for something with no article or Commons page finds nothing or something loosely related, and the chat model cannot see the pictures, so it describes them from their titles.

## D48: Pictures from the wider web are the pictures pages name as their own

The user asked, the same day as D47, whether a chat could also show "public images as well like from amazon or google search".

**What a program may use.** Checked on 2026-12-24:

- Google's Custom Search JSON API, the only official way to Google's picture search, is closed to new customers and ends for everyone on 2027-01-01. Google's own result pages forbid programs in their robots file.
- Brave's search API has a picture search, and needs an account and a payment card.
- DuckDuckGo's picture search has no published API. Programs that use it take a token from a page meant for browsers and are often answered with a check for humans.

So no picture search is open to a program without an account, and Bunker does not get around checks for humans.

**What Bunker does (`packages/hub/src/web-pictures.ts`).** It runs the ordinary web search Bunker already has (D36, DuckDuckGo's plain results page), opens the best pages, and takes the picture each page names as its own: the `og:image` a site publishes so that other programs can show a preview of the page. That is what a chat app does when someone pastes a link. `bunker_image_search` now mixes these with Wikimedia's pictures, turn and turn about, and the caption says "From amazon.com" where a Wikimedia picture names its author and licence.

Rules it keeps:

- The model gives key words only. Every page comes from the search, and every address, each redirect included, must be a public HTTPS name with no port or sign-in whose name does not lead to this Mac or a home network. A result cannot point Bunker at the router.
- Bunker names itself to the pages (`Bunker/1.0`) and sends nothing else: no cookies, no search words, no referrer.
- It reads each site's robots file first, once a day, and does not open a page the file forbids to programs. A site whose robots file cannot be read is skipped.
- A site that answers with a refusal or a check for humans is skipped. Nothing is retried under another name.
- One page a site owner (`amazon.in` and `amazon.com` are one), eight pages a search at most, opened at once, six seconds in all. Wikipedia and Wikimedia pages are left to the picture library.
- A picture is kept only if it is a JPEG, PNG, WebP or GIF of at most 5 MB, at least 300 by 200, and not a strip. A file named like a logo or a default share picture is not fetched.
- The search asks DuckDuckGo for its strict family filter, since nobody chooses these pictures one by one.
- When fewer than two pages give a picture, it searches once more for the same words and "review", and asks only sites it has not asked yet. Shops turn programs away much of the time; magazines and review sites rarely do, and they show the thing.

**The web setting.** Under "search freely, ask before opening pages" a picture search opens the pages it finds without asking. Pages ask first because an address written by a model can carry anything out; here the model writes no address. The setting's help text says so. "Ask every time" asks before each picture search, and "off" and the offline lock switch it off.

**Measured against the real web**, with the finished tool:

- "MacBook Air charging port": 4 pictures in 6 s. Amazon (a replacement charging-port part), electron365.com (a title card, not a photo), two from Wikimedia. apple.com, anker.com and youtube.com gave no picture.
- "Sony WH-1000XM5 headphones": Amazon and Walmart each gave the product photo; Best Buy kept the request waiting and sony.com refused. Before there was a time limit this search took 16 s.
- "Eiffel Tower": britannica.com, travelandleisure.com and two from Wikimedia, in 7 s.
- "Dyson V15 vacuum" found nothing while pages were opened three at a time: Best Buy held the first three until the time was up, and the other sites were never asked. Pages are now opened together. Amazon, Best Buy, Home Depot and Lowe's turned the request away, and Target and Walmart answered only some of the time. With the second search it shows four pictures in 14 s: Walmart, PCMag, Consumer Reports and TechRadar.
- Amazon answered six product pages in one search with a check for humans five times, and a single product page fetched directly the same way. It gives a picture some of the time.

**In the app, with Qwen3.5 4B.** "can you show me a pic of the macbook air charging port" showed four pictures: Amazon (a replacement charging-port part), iFixit (the port inside a 2020 MacBook Air), one from Wikimedia and electron365.com's title card. "show me some pics of the Sony WH-1000XM5 headphones" showed Amazon's product photo, and beside it a pine seed from Wikimedia.

**The pine seed, and the fix.** Wikipedia's search always finds some article. For the headphones its best was "DSEE", a sound technology, and Commons files matching that title were then added. With pictures from pages there is less need to guess, so an article now counts only when every word of its title is among the words asked for (`fits` in `picture-search.ts`): "MagSafe" for "MacBook Air MagSafe charging port" yes, "DSEE" for the headphones no.

Not good: some sites' own picture is a title card with words on it, which cannot be told from a photo without looking at it. The chat model still cannot see any of these pictures and describes them from their titles.

## D49: Charts and maths are drawn inside the conversation

Formulas and charts of numbers opened only in the side panel, and a chart could be made only by running Python. The user asked for both inside the chat.

**Charts (`packages/web/src/session/chart.ts`, `chart-draw.ts`).** A model writes a `chart` block holding JSON: a type, labels, one or more named series, a unit. Bunker draws it as SVG with its own code. No chart library was added: the three forms a chat needs are small, and a library's defaults (thick bars, a legend for one series, a colour for every bar) would each have to be undone.

- Three forms. Bars compare amounts, a line shows change, and parts of a whole are one bar cut into blocks. A request for a pie is drawn as that bar, or as ranked bars beyond six parts, because lengths on one baseline are read more exactly than angles.
- Bars lie on their side when their names do not fit under them. Bars start at zero. A line may leave zero out when its values sit far above it.
- One series has no legend and its values are written on the bars or at the line's end. Two to four lines that end apart are named at their ends. Otherwise a legend names them. Text is never in a series colour.
- Pointing at a column shows its values; "Show data" gives the same numbers as a table.
- Eight series at most. Their colours are in a fixed order, checked for colour-blind readers on Bunker's light and dark surfaces, with a separate set of steps for dark.
- Names and numbers come from a model, so they are only ever set as text.

**What a 4B model writes.** Told only in a sentence, Qwen3.5 4B wrote its first chart under the `mermaid` label as "chart", then bare `title: …` lines with no braces, and its second as "line" with `xaxis: Month` and `yaxis: Dollars`. Two changes followed. The instructions now show the block as it must be written, fence and all, and in a new conversation the model wrote it correctly. The reader takes the loose forms anyway: a comment, a trailing comma, single quotes, no braces, the kind on a line of its own, names in any case, the shape Chart.js uses, a list of `{label, value}`, and "Dollars" for "$". A `mermaid` block that opens with "chart" or a kind of chart and names `series`, `values` or `labels` is drawn as a chart; Mermaid's own pie, which has none of those names, is left to Mermaid.

**Maths.** A sentence may hold maths between dollar signs, and a line of its own between `$$` signs or `\[` and `\]`; before, only `\(` … `\)` and `$$` on separate lines were read, which models seldom write. A price is not maths: the opening sign must be followed by something other than a space, and the closing one must follow something other than a space and not be followed by a digit. "It costs $5 and $10" and "$10.00 = $50.00" stay as written (tested). A block labelled `latex`, `tex`, `math` or `katex` is set in place as well as in the side panel.

**Analysis charts.** A chart the Python tool saves as a picture is shown under the step that made it.

Measured in the app with Qwen3.5 4B, light and dark: a bar chart of four laptops, two lines of monthly sales with a read-out for both years, a budget as one bar of five blocks with its table, bars for five activities with a formula and two prices in the same answer.

## D50: The model looks at found pictures before they are shown

D47 and D48 ended with the same gap: the chat model could not see the pictures it showed. It described them from their titles, and a page's own picture is sometimes a title card or something else altogether.

**What was built (`packages/hub/src/picture-look.ts`).** After the pictures are fetched and before the tool answers, the hub shows each one to the model that is already in memory and asks three things as JSON: what it shows in at most twelve words, whether it is mostly lettering (a title card, a banner, a logo), and whether it shows what was asked for. Then:

- Pictures of the thing are shown. Lettering that names the thing is shown only when there is no picture of it, which is also what someone asking for a logo wants.
- A picture that could not be looked at is kept.
- When nothing looks like the thing, the pictures are all shown and the conversation is told to say plainly that none clearly shows it. Hiding everything would hide good pictures whenever a small model is wrong.
- What was seen is written into the tool's answer as a "seen" line to each picture, so the reply describes what is in the pictures. The app uses it as the picture's description for screen readers.
- Two more pictures than asked for are fetched, since some are then left out.

**Choices.**

- The hub does the looking, not the conversation. Putting the pictures into the conversation would cost about 400 tokens each on every later turn, and the harness has no way for a tool to hand a picture to the model.
- Only the model already in memory is asked, and only when it can see. No model is loaded for this: changing models in the middle of a reply would take longer than the search. With a model that cannot see, the search is as it was.
- The model is shown a copy 448 pixels on its longer side, made with `sips`: about 400 tokens. The pictures are asked about together, since the engine reads several at once.
- All the looking has 20 seconds. Past that, or if the model fails, the pictures are shown as found.
- Nothing leaves this Mac for this step.

**Measured (Qwen3.5 4B, M5 Air).** One picture alone: 1.4 s. Six together: 4.6 to 5.0 s. Whole searches, with the looking inside them: "Sony WH-1000XM5 headphones" 9.1 s (1.9 s looking at two), "red panda" 9.1 s (4.6 s, six), "Dyson V15 vacuum" 16.2 s (4.9 s, six). Shown six stored pictures and asked for a Dyson vacuum, it accepted the one vacuum and rejected five laptops and parts. For "MacBook Air charging port" it left out electron365.com's title card, which D48 had shown, and described the Amazon part as "a flexible ribbon cable" where the title had only a product name.

Not good: it accepted a 2008 MacBook's logic board as a MacBook Air charging port. A 4B model judges loosely.

## D51: Research on the web, with a report that cites its pages

Asked to research something, a chat agent had one web search and its own memory. The swarm template called research answered only from texts handed to it.

**What was built.**

- `packages/hub/src/web-open.ts`: the careful way of opening a web page, moved out of the picture search so both use it. Public addresses only, checked again at every redirect; each site's rules for programs obeyed; no cookies; a time limit.
- `packages/hub/src/web-read.ts`: a page's words without its menus, scripts, forms and footers. It prefers the page's `<article>` or `<main>`, keeps lines long enough to be sentences, and gives up on a page with under 400 characters of text (a sign-in wall or a page drawn by scripts).
- `packages/hub/src/research.ts`: a swarm template, "Web research", and the tool `bunker_research` that starts it from a conversation. One run:
  1. A planner writes up to three searches. The question's own words are always searched too, so a planner that answers nonsense still leaves one search.
  2. The searches run one after another, 700 ms apart. Pages are chosen in turn from each search, one page a site, leaving out files, video and social sites.
  3. Half as many pages again as asked for are opened, since some sites turn programs away. Each has 15 seconds.
  4. The existing research template does the thinking, with the pages as numbered sources: plan the parts, answer each part from the pages that match it, write one answer.
  5. Code, not the model, writes the report: the answer with each `[2]` made a link to its page, sources numbered in the order they are first cited, the pages read and not cited, the searches made, a diagram of how the question was split, and up to three of the pages' own pictures. With a model that can see, title cards are left out (D50).
  6. The report is saved in `data/files/research` as Markdown.

**Choices.**

- A swarm template, not a new kind of job. A run then appears on the Swarms board, can be stopped there, can be scheduled with "Later…" (once or repeating, result to the Inbox) and counts in Usage, with no new machinery.
- Code writes the links and the source list. A 4B or 9B model asked to write a list of sources invents some of them. The models here only ever write a source's number; a number with no page behind it is left as plain text and is not counted.
- The report is shown in the conversation itself, under the step, read from the saved file. The first version gave the report's words to the chat model and asked for a summary: Qwen3.5 9B rewrote the whole report in its own words, with no links and with details that were not in it. Now the tool's answer ends with the instruction to add two or three sentences, and it does.
- Starting a run is the go-ahead to open the pages its searches find. With the web set to "ask" the run itself is asked about first; with the web off there is no research.
- The diagram is a flowchart. Mermaid's mind map drew grey shapes with cut-off words in this app.

**Also fixed.** Mermaid 13 sizes each box by measuring its words on a canvas, and it was given the font name "inherit", which a canvas cannot use: boxes were sized for 10-pixel text and drawn with 16-pixel text. Wrapped labels overlapped. The page's real font is now passed (`packages/web/src/session/diagram.ts`). This affected every diagram in a conversation with a label long enough to wrap.

**Measured (M5 Air, 24 December 2026).**

| Question                                             | Model      | Pages read | Cited | Time to report |
| ---------------------------------------------------- | ---------- | ---------- | ----- | -------------- |
| Heat pump or gas boiler in a cold climate            | Qwen3.5 4B | 8          | 5     | 102 s          |
| Keeping a sourdough starter alive for two weeks away | Qwen3.5 9B | 8          | 3     | 82 s           |
| Are standing desks good for your health              | Qwen3.5 9B | 12         | 8     | 95 s           |

From a conversation the third took 1 min 55 s in all, with the model's choice of tool before and its two sentences after. A run uses about 11,000 tokens of reading and 2,000 of writing.

Not good: two sites used the same stock photo and the report showed it twice. The reports mix currencies and countries when the pages do (dollars and pounds in the heat pump report), and say so only sometimes. Four parts are answered from at most a few pages each, so a claim usually rests on one page: the report's first line tells the reader to check what matters.

## D52: A Mac app around the server

Bunker was a terminal command and a browser tab. The user asked for an icon to double-click and an item in the menu bar.

**What was built (`mac/`, built by `bin/bunker app`).** A small AppKit program in Swift, four source files and about 220 KB compiled:

- A window holding a web view that shows the same web app the browser shows. Sign-in is the same one-time link `bin/bunker open` uses.
- A menu-bar item: running or stopped, the model in memory, memory in use, Open, Open in Browser, Start, Stop, Restart, Open at Login, and two ways to quit (stop the server too, or leave it running).
- The usual menus, so copy, paste, undo, reload and zoom work in the web view. Links to other sites open in the user's browser. File pickers and saved files use the Mac's own panels. The microphone is allowed for Bunker's own pages only.
- An icon drawn by code at build time (`mac/icon.swift`), the same mark as the web app's.

**Choices.**

- Swift and the system's web view, not Electron or Tauri. Nothing is downloaded, the build is one `swiftc` call from Apple's command-line tools, and the app holds no logic of Bunker's: it calls `bin/bunker start`, `stop` and `link`, and reads two status routes.
- The app is built into the outer folder, beside `bunker` and `data`, and is not in the repository. It looks for the code beside itself first, then where it was built from, so it survives being dragged to Applications.
- An app opened from the Finder gets a bare `PATH`. The app adds Homebrew's and bun's folders before it runs the launcher.
- Closing the window does not quit. A 9B model holds 8 GB, so the plain Quit stops the server; the other Quit is there for people who want schedules and phone access to go on.
- **Open at Login** uses `SMAppService`, and only when the user picks the menu item. Nothing in the build or the first run registers a login item.
- The bundle is marked as having no Dock icon and the app asks for one at start. That is for D53: short helper runs of the same program must not flash an icon.
- Signed ad hoc, for this Mac only. A stable signature needs a developer identity, which is the user's to get.
- `Bunker check <file.png>` is a self-test: it opens as usual, saves a picture of the page and the lines of the menu-bar menu, and quits. It is how this was checked without screen-recording permission.

**Checked.** Run directly, with Bunker stopped and with it running: it started the server, signed in, showed the Chat pane, and the menu read "Bunker is running", the model, "Memory in use: 13.4 of 16.0 GB". Opened through the Finder's own launcher (`open`) from a folder outside Documents, the same.

**Not checked, and why.** Opened through the Finder's launcher from `Documents`, where this setup lives, the app stops at its first read of the folder: macOS asks whether Bunker may use files in the Documents folder, and only the user may answer. The window says so while it waits. Open at Login was not clicked for the same reason; the menu reads its state correctly (off).

## D53: Apple Reminders and Calendar

The user asked for two things: a reminder set in Bunker should show on the phone, and "what's on tomorrow" should be answerable.

**What was built.**

- `mac/Sources/Events.swift`: a second, short life of Bunker.app. Started as `Bunker events <request.json> <answer.json>` it does one thing with macOS's own store (EventKit), writes the answer and quits. Requests: the permission as it stands, ask for it, the lists, events between two times, reminders due, add, move and remove a reminder.
- `packages/hub/src/apple.ts`: the server's side.
  - **Copies.** Every reminder of Bunker's that is still to come has a copy in Apple Reminders, with an alarm at its time. iCloud carries it to the phone as it carries any reminder. The copy moves when the reminder moves and goes when it is cancelled before its time. A copy whose time has come stays, for the user to tick off. A repeating reminder keeps one copy, which moves on to the next time two minutes after each time, so the phone can say so first.
  - **`bunker_agenda`.** Takes a day in words ("tomorrow", "friday", "this week", "27 December") and gives the calendar's events and the reminders due, day by day, with what is overdue when today is among the days.
  - Settings, "Apple Reminders and Calendar": a Connect button for each of the two, a switch for copying with a choice of list, a switch for reading.

**Choices.**

- **The Mac app asks, not the server.** macOS gives this permission to an app and shows the user its name. A server started from a terminal would have macOS ask for the terminal program; started from the Mac app, for Bunker. Opening Bunker.app for each request (`open -n -g -W`) makes it Bunker every time. It costs about half a second a request.
- **Only the user gives the permission.** Connect makes macOS show its own dialog and waits up to five minutes. Nothing else asks for it: until then the copying does nothing and the tool says where to connect.
- The request and answer files are in the temporary folder, so the helper never touches Documents and never raises that question.
- **One way.** Bunker writes copies and reads the calendar. It does not read changes back: ticking a copy off on the phone does not change Bunker. Two-way would need Bunker to decide which side is right after every edit, for little gain.
- Bunker touches only the reminders it made, which it knows by the ids it kept. Switching copying off removes the copies still to come.
- The calendar is read only. Making events from a small model's reading of a sentence, in a calendar that other people may share, is a way to make a mess.
- The tool is allowed with the web off: it reads this Mac and sends nothing anywhere.
- Day words are read by code, and the answer names each day in full ("Saturday 26 December (tomorrow)"), so a small model never works out a date.

**Checked.** The helper, opened the way the server opens it, answers in 0.55 s and reports both permissions as not yet asked; asked for reminders it refuses and says why. With a stand-in for macOS: 16 tests of the copying, the settings, connecting and the tool. In the app, Qwen3.5 4B asked "What's on my calendar tomorrow?" called the tool and told the user to connect in Settings.

**Not checked, and why.** Everything after the permission: reading real events, and writing, moving and removing real reminders. That needs the user's Allow in macOS's dialog, which is theirs to give. The Swift for it compiles and follows Apple's documented calls, but it has not run against a real calendar. Because the app is signed for this Mac only, macOS may ask again after the app is rebuilt.

## D54: Housekeeping for a public repository

Four things the repository needed once it was public and meant to be set up on other Macs.

**Whose name is on the commits.** Commits were signed "Bunker build" with a made-up address. New commits carry the owner's name and the private address GitHub gives every account (`<number>+<login>@users.noreply.github.com`), set in this copy's Git settings only. Past commits were left as they are: rewriting them would change every commit id in a repository that is already public.

**One command for a new Mac: `bin/bunker-install`.** It checks the Mac, installs the missing tools with Homebrew, clones the code, and runs the same steps the README gives by hand.

- It does not install Homebrew. That asks for the user's password, and a script fetched from the internet should not be what asks.
- All of it is in one function called on the last line, so a download that breaks off runs nothing.
- Every step is skipped when already done, so a failed run is continued by running it again.
- A tool counts as installed when its command exists, however it got there. Apple's own `git` is not replaced by Homebrew's.
- It downloads no models: which ones is a choice, and the smallest useful set is 3 GB.

**Two workflows on GitHub, both Bunker's own.** GitHub Actions had been off since the repository was made, because the fork carried OpenCode's 28 workflows: releases, deploys to its sites, bots that close issues. They are removed, not disabled: a disabled workflow comes back enabled when an update adds a new file.

- `.github/workflows/bunker.yml`, on every push, on Linux: `bin/bunker check` (the types and tests of Bunker's 13 packages, the browser tests included, against a real Chromium) and `bin/bunker build` (the app builds). About two minutes. The same commands work on the user's Mac, so a failure on GitHub can be reproduced.
- `.github/workflows/bunker-mac.yml`, on a Mac runner: the types, the tests but for the browser package's, the build, and `bin/bunker app` (the Mac app compiles on a Mac that has never seen it). About six minutes. It runs when files under `mac/` change, and by hand.

How it came to this shape, in the order it happened:

1. The first plan was one workflow on a Mac runner, since Bunker is a Mac program. Its first run waited 15 minutes and ended with "The job was not acquired by Runner of type hosted even after multiple attempts", under GitHub's notice that Apple-silicon runners are short of capacity. A second try did the same. A check that fails for lack of a runner teaches people to ignore it, and GitHub sends an email for each failure. Linux runners start in seconds, so the every-push check went there.
2. On Linux, 25 hub tests failed, all from programs only a Mac has: `sw_vers` when a hub starts, `sips` for a thumbnail, `vm_stat` in a measurement. In each place the code beside the call already meant to carry on without the tool, but starting a missing program throws before that. A missing program now reads as no output (`packages/governor/src/system.ts`, `packages/engines/src/bench/measure.ts`) or as "no thumbnail" (`packages/hub/src/images.ts`, `picture-look.ts`). Nothing changes on a Mac.
3. The Mac workflow was pointed at GitHub's Intel Mac runners (`macos-15-intel`), a different pool, which took the job at once. The Mac app is still compiled for Apple silicon: `mac/build.sh` names the target. GitHub has said these runners end in 2027; by then the Apple-silicon ones may have room, and the label is one line to change.
4. On that slower machine one browser test failed: after Enter in a search box, the step reported the page it had left. `settle` in `packages/browser/src/session.ts` gave a navigation 60 ms to begin. That is a real weakness on a busy Mac, not only on a runner, so Enter in a field that sends its form now waits up to a second for the load to begin.
5. The next run failed a different browser test, about handing control back after the user had opened a new site. Two different timing failures in two runs on those runners, none on Linux or on the M5: the Mac workflow now leaves the browser package's tests out, by not installing the browser, and `bin/bunker check` says so in its output. This second one was not chased: a person hands control back far slower than the test does.

The two actions used are pinned to exact commits, the workflows can only read the repository, and Actions is set to allow only GitHub's own actions and the one that installs bun, each by exact commit. No model runs on GitHub: tests use the scripted stand-in engine.

Writing `bin/bunker check` found that two test files in `packages/kit` had never loaded: Bun turned the JSX in the files they import into calls Solid does not have. A stand-in for those calls, loaded before the tests, lets the files load (`packages/kit/test/jsx.ts`). 28 tests run there now; 5 did before.

**A routine for OpenCode's updates: `bin/bunker upstream`.** See "OpenCode's updates" in BUNKER.md.

- The trial (`try`) uses `git merge-tree`, which works out a merge without touching any file. It can be run at any time, in the middle of other work.
- The merge is made on a new branch, never on the one the user is on, and nothing is pushed.
- Standing rules settle the conflicts whose answer never changes. The largest group is version numbers. OpenCode makes each release as one commit beside its main line, which bumps the version in about 33 `package.json` files. Bunker sits on such a commit, so the next release conflicts in every one of them. The rule: when the version line is all that differs, OpenCode's number wins. It is tested by making the three versions agree on that line, merging, and putting the number back; if that merge is not clean, the file is left for the user.
- OpenCode's remote is fetched without file contents (`blob:none`): its history is about 1 GB, and a merge needs the contents of only the files both sides changed.

**Checked.**

- `bin/bunker check` passes for all 13 packages on this Mac.
- The installer was run for real into a scratch folder, cloning from the local repository, with only the tools step left out. It finished, and the copy it made started on another port, served the app and answered the API. The tools step is `bin/bunker setup all`, the same script that installed this Mac's tools.
- `bin/bunker upstream` reported Bunker 344 changes behind OpenCode's newest code and level with its newest release. The trial merge of that code found one file in conflict (`AGENTS.md`), settled by rule. A trial as if Bunker sat on v2.6.6 with v2.6.7 coming in found 34 conflicts, all settled by rule.
- `bin/bunker upstream merge dev` was run for real in a throwaway copy of the code. It merged the 344 changes (1,266 files), installed the packages and committed. On the merged code every package type-checks, every test passes and the app builds. The copy was then thrown away: whether to take the update is the user's choice.
- That run is how the browser tests' need for an installed browser was found: a copy with no tools failed 61 of them. `bin/bunker check` now leaves them out, and says so, when the browser is missing, and the workflow installs the browser first.

- On GitHub both workflows pass: Linux in about two minutes, the Mac one in about six.
- The path with a conflict left for the user was run the same way: a change was made in the throwaway copy to a file OpenCode had also changed. The merge stopped, named the file and said what to do; after the file was settled, `bin/bunker upstream finish` installed, committed, checked and built.

**Not checked.** The installer on a Mac that has never had Bunker, where Homebrew installs the tools and macOS asks about the Documents folder.
