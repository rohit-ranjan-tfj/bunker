# Build log

Status of the unattended build. One section per milestone; skipped or cut items are listed under "Open" with the reason.

Approved plan: `~/.claude/plans/joyful-fluttering-pike-of-7da2a36c-adb2-4dfa-996f-b9e3bfd5f583.md`

## Machine

MacBook Air M5, 16 GB memory, macOS 26.6.2. Started on battery at 78%. Free disk at start: 63 GB.

## Milestone 0: fork, toolchain, measurements (started 2026-12-23 20:20)

Done

- Cloned `anomalyco/opencode` (blobless) into `bunker/`; branch `bunker` created from tag `v2.6.7`.
- Read-only checkout of `v1.18.35` at `../ref-v1` as the web app seed.
- Homebrew: `bun` 1.5.0, `node`, `llama.cpp`, `python@3.11` installed. The repo pins bun 1.4.4; 1.5.0 installs and runs it.
- Data folder `~/Bunker` created. Server state lives in `~/Bunker/state`; nothing is written to `~/.config/opencode` or `~/.local/share/opencode`.
- `bun install`: 977 packages, 2.3 GB. Three upstream patches no longer apply to their packages (`@standard-community/standard-openapi`, `@ai-sdk/mistral`, `@ai-sdk/google`); none is used by Bunker. Blocked install scripts were left blocked.
- Server runs from source (`bin/bunker-server`), password required, 214 API operations, serving the built web app.
- `sandbox-exec` test passed (D4).
- Web app packages created and building: `kit`, `session-ui`, `compat`, `web` (D6). Type-check clean, production build 26 MB in 3 s.
- First end-to-end session from the browser passed at 21:05 (D7).
- Fake engine and its 9 tests (D8); governor fit estimates and their 16 tests.
- `mlx-community/Qwen3.5-4B-MLX-4bit` downloaded (3.06 GB).

- omlx 0.8.9 installed from source into `~/Bunker/tools/omlx` (1.4 GB); `unsloth/Qwen3.5-4B-GGUF` Q4_K_M (2.74 GB) and `mlx-community/Qwen3.5-9B-MLX-4bit` (5.98 GB) downloaded.
- Engine layer built and measured (D9, D10): supervisor, gateway, omlx and llama.cpp drivers, model inspector; 33 tests.
- Hub mounted at `/api/bunker`: status, live system readings, installed models with fit estimates and per-model settings, engine load and unload.
- Chat on a real model from the browser: first token 1.8 s, 38 tok/s, title in 1.8 s (D11).

## Milestone 1: shell, library, Chat, Work, Code, history (started 2026-12-23 21:25)

Done

- New shell: pane rail, per-pane history (search, pin, rename, export, delete), memory meter, start screens, composer with model picker and thinking switch, permission and question docks, Models pane with tuning (context, parallel requests, cache precision, thinking) and a live memory estimate.
- Model library: curated catalogue, Hugging Face search, every variant with size and fit, download queue with pause, resume and cancel that survives a restart, delete with confirmation. A 3.4 GB download and a 2.7 GB delete were done from the app.
- Work on Qwen3.5 4B: search, two reads, an approved file write and a summary in 60 s.
- Review panel for Work and Code: changes with diffs, undo and restore, file browser and viewer, and a terminal in Code (xterm.js over the server's PTY route). Works in plain folders (D12).
- Message box: attach pictures and text files (button, paste, drop), `@` file mentions, `/` commands. Qwen3.5 4B read the text in a pasted picture.
- Settings pane, command palette (Cmd+K), search inside conversations (D14), phone-width layout, dark and light.
- Code on its own agent profile (D13); approval cards show the proposed change (D15).
- Tests at this point: engines 33, governor 20, library 67, hub 6 (file routes, including refusal of paths and links that leave the home folder).
- 22:42. Milestone 1 is functionally complete about 1 h 20 min after it started, well inside its box.

## Milestone 2: governor, speed controls, small-model mode, built-in tools, maintainer (started 2026-12-23 22:42)

Done

- Small-model mode at the gateway, with a nine-task coding check and a three-round off/on comparison (D17).
- Presets per model (Balanced, Quick, Long documents, Team), a thinking limit, and a Measure button that records load time and tokens per second on this Mac.
- Memory guard (D23).
- Built-in tools and the "Internet for agents" setting; keyless web search (D18). A plan card above the message box.
- Bunker's own tool server (D19) and the Maintain pane (D20).
- 00:05. Checked on the real 4B model: web search and page fetch, the maintainer (find a model; a one-word code change with its check), and Measure (47 tokens/s alone, 79 in total with two at once, 4,269-token prompt read at 1,223 tokens/s).

## Milestones 3 to 5: Images, Swarms, Browser (started 2026-12-23 23:20)

Done so far

- Images: `@bunker/images` (mflux worker, job queue, gallery), hub routes, the pane (prompt, sizes, steps, seed, references, progress, gallery, large view), and an `image_generate` tool for agents. FLUX 3 Image Klein q4 (5.33 GB) installed through the library.
- Real pictures from the Images pane (00:20 to 00:45, 24 Dec): 512 px in 20 s, 768 px in 45 s, 1024 px in 82 s, and an edit of a 1024 px picture ("make it night, with a full moon") in 249 s. All four came out right. Asked in Chat on the 4B, "make me a picture" took 60 s end to end.
- Swarms: hub routes, live board, run list, resume, all five templates. On the 4B: four voters 12 s; map and reduce over a folder 35 s; explore-then-implement 161 s, tests green.
- Browser: hub routes, live view with take-over, site rules, questions on every pane, task runner, and the `bunker_browser` tool. The Work agent on the 4B opened a page through it after the "Open example.org?" question was answered in the app: 36 s.
- Browser tasks on real models: MolmoWeb 2 4B (llama.cpp, 41 tokens/s) searched a local test catalogue by sight (click, type, Enter, answer) after the form question was allowed in the app; Qwen3.5 9B answered a question from a Wikipedia page by text in 30 s. Take-over tried in the live view: click, type, Enter all reached the page.

## Milestone 6: Automations, reminders, inbox (00:30 to 00:55, 24 Dec)

Done

- `when.ts` (times and repeats as they are said, 18 tests), `automations.ts` (schedule, runs, the `bunker_remind` tool), `inbox.ts`, `notify.ts`, with 15 tests on a fake clock.
- The Automations pane (reminder or agent task, a live line saying what the time means, run now, pause, change, delete), the Inbox pane (grouped by day, opens to the result with a way back to the conversation or swarm run), an unread count on the rail, a passing note when something arrives, "Later…" in the Swarms form, and a notifications switch in Settings.
- Seen working in the app on real models: a reminder from the pane, a reminder asked for in Chat, a scheduled Work task, and a scheduled swarm over a folder. Details in D25.

Not done yet

- Test conversations from these checks are still in the history lists; the final pass removes them.

## Milestone 7: previews, arena, knowledge (00:55 to 02:35, 24 Dec)

Done

- Previews beside the conversation (pages, drawings, diagrams, formulas, documents, pictures), served from their own address with their own rules; see D26.
- Arena: one question to two to four models in turn, with speed figures, "Best answer" picks and a tally; see D27.
- Knowledge: `packages/knowledge` (25 tests), helper models in the engine layer (5 new tests), hub routes and tools (7 tests), the Knowledge pane, memories with a "Remember this?" question, ChatGPT and Claude imports; see D28.
- Downloaded for it and for voice: EmbeddingGemma 2 (1.27 GB), Qwen3 Reranker 0.6B (0.35 GB), Parakeet 0.6B v3 (2.51 GB), Kokoro 82M (0.39 GB). Weights on disk: 21 GB of the 30 GB cap; 27 GB free.

Not done yet

- Voice (the models are on disk), data analysis, the tier-4 extras.
- The test folder `~/Bunker/files/work/knowledge-check`, the sample import and the test conversations are still there; the final pass removes them.

Open

- Commits use a local placeholder identity (`Bunker build <bunker@localhost>`) because this Mac has no git identity set. Change it with `git config user.name` and `git config user.email` in `bunker/` if you want your own on later commits.
- Measurements so far were taken with other apps holding about 9 GB of the 16 GB. The final pass should repeat them with those apps closed.
- Pictures at 1024 px lean on swap with those apps open (3 to 5 GB while a job runs, given back when the image model is released). The form starts on 768 px for that reason; see D24.
