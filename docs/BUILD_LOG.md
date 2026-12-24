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

## Milestone 7: previews, arena, knowledge (00:55 to 01:41, 24 Dec)

Done

- Previews beside the conversation (pages, drawings, diagrams, formulas, documents, pictures), served from their own address with their own rules; see D26.
- Arena: one question to two to four models in turn, with speed figures, "Best answer" picks and a tally; see D27.
- Knowledge: `packages/knowledge` (25 tests), helper models in the engine layer (5 new tests), hub routes and tools (7 tests), the Knowledge pane, memories with a "Remember this?" question, ChatGPT and Claude imports; see D28.
- Downloaded for it and for voice: EmbeddingGemma 2 (1.27 GB), Qwen3 Reranker 0.6B (0.35 GB), Parakeet 0.6B v3 (2.51 GB), Kokoro 82M (0.39 GB). Weights on disk: 21 GB of the 30 GB cap; 27 GB free.

## Milestone 8: voice (01:41 to 01:55, 24 Dec)

Done and checked

- Dictation: a microphone button in every message box. The browser records, turns the sound into a 16 kHz WAV file itself, and Parakeet on this Mac writes it out at the caret. Nothing is sent anywhere else.
- Recordings: attach an audio or video file and its words are attached as a text file, so "summarise this" works with any model. Formats the Mac reads (m4a, mp3, wav, aiff, mp4 and others) are converted with the Mac's own `afconvert`; Ogg, Opus and WebM are decoded in the browser. Work and Code agents have a `bunker_transcribe` tool for recordings in their folder.
- Read aloud: a speaker button under every answer. Markdown marks, code blocks and link addresses are taken out first; the text is spoken a few sentences at a time, the next piece fetched while the current one plays; pressing again stops it.
- Settings has a Voice section: 41 voices (American, British, Spanish, French, Hindi, Italian, Portuguese), reading speed, and a sample.
- Checks: hub tests 126 pass (6 new); web tests 17 pass (9 new for the speech text and WAV helpers).
- Measured through Bunker's own routes: 10.6 s of speech made in 9.5 s the first time (with the model loading) and about 1 s after; the same 10.6 s written back out in 1.8 s, with one place name misspelt ("Balem" for "Belem"). A Hindi sentence in a Hindi voice was spoken in 0.9 s; nobody listened to it, so its quality is unchecked.
- In the app: an m4a voice memo attached in Chat became "tram-memo transcript.txt" and Qwen3.5 4B summarised it correctly; an Ogg-named file went through the browser's own decoder and came back transcribed; Read aloud fetched two pieces of speech, showed Stop while playing and returned to Read aloud at the end; the Work agent found a voice memo in its folder, transcribed it with the tool and wrote `notes.md` from it in 15 s.
- Installed into Bunker's own copy of the MLX engine (`~/Bunker/tools/omlx`, now 1.5 GB) so Kokoro can speak: the packages the engine lists as its `audio` extra (misaki, espeakng-loader, phonemizer-fork, spaCy, num2words and their dependencies) and spaCy's small English model (12 MB, from spaCy's own releases). See D29.
- Also fixed: opening a new conversation asked the server for its approvals before the server knew the conversation, which left two "not found" lines in the browser console each time.

Not checked

- The microphone itself. The built-in browser used for these checks blocks it, and the plan leaves the permission click to you. What was seen: with the microphone blocked, the box says so in plain words. Everything after the recording (conversion, transcription, insertion) was exercised with files.
- No person has listened to the speech. It was verified by transcribing it back.

## Fix: commands confined, keys out of reach (01:55 to 02:05, 24 Dec)

Found while planning data analysis: the sandbox for agent commands (D4) had been tested but never connected, and commands could see the local server's password in their environment. Every commit before this one has that gap. Fixed and checked; details and limits in D30.

- New: `packages/core/src/shell/sandbox.ts` (8 tests that run real commands under the sandbox), `packages/hub/src/sandbox.ts` (6 tests, including the real permission rules), a "Confine commands" switch in Settings.
- Checks: hub tests 132 pass; the harness's own 27 shell test files pass (3,498 tests); through the running server an agent's command saw no password, could not write outside its folder and could not read the key folder.

## Milestone 9: data analysis (02:05 to 02:20, 24 Dec)

Done and checked

- `bunker_table` and `bunker_python` for Work and Code, running in a sandbox that reads one folder, writes only its `analysis` subfolder and has no network (D31). Charts and saved tables show under Previews; a new "table" preview draws CSV files.
- `bin/bunker-setup`: one script that reports and installs everything under `~/Bunker/tools` (engine, speech packages, image generator, browser, analysis). Until now those were installed by hand during the build and nothing recorded how.
- Checks: hub tests 140 pass (8 new run real Python inside the real sandbox: results, saved files, and refusals to change data, read elsewhere or use the network); web tests 20 pass (3 new).
- Real run with Qwen3.5 4B on a 400-row sales file: correct region and amount, a chart and a monthly table that match the known totals exactly. Details and the two prompt-side fixes it led to are in D31.
- `bin/bunker-setup` with no argument reports all six parts ready on this Mac. Its `analysis` part was run in an empty folder and built a working environment (200 MB).

Not checked

- The other parts of `bin/bunker-setup` (engine, voice, images, browser) are written from the commands used during the build and from the installed versions; they were not run again, because that would download several gigabytes a second time.

## Launcher and process hygiene (02:20 to 02:27, 24 Dec)

Done and checked

- `bin/bunker` (start, stop, restart, status, open, link, logs, build, setup). Checked: stop, start, a second start that says it is already running, status, and a one-time sign-in link that signed in a browser tab whose saved sign-in had been removed.
- Engines can no longer outlive the server (D32). Checked with a real loaded model and `kill -9`.
- `bunker_restart` for the maintainer, asked for before it runs. Checked through a real Maintain conversation with the scripted model.
- Checks: engines tests 46 pass (3 new), hub tests 142 pass (2 new).

One fault found and fixed on the way: `bin/bunker start` reported "did not start" because it looked at the process's name a moment too early.

Not checked

- `bin/bunker open` itself, which hands the link to the Mac's default browser. The link it would open was checked instead; opening the user's browser while they are away seemed wrong.

Not done yet

- The tier-4 extras.
- The test folders under `~/Bunker/files/work` (`knowledge-check`, `voice-check`, `sandbox-check`, `data-check`), the sample import and the test conversations are still there; the final pass removes them.

Open

- Commits use a local placeholder identity (`Bunker build <bunker@localhost>`) because this Mac has no git identity set. Change it with `git config user.name` and `git config user.email` in `bunker/` if you want your own on later commits.
- Measurements so far were taken with other apps holding about 9 GB of the 16 GB. The final pass should repeat them with those apps closed.
- Pictures at 1024 px lean on swap with those apps open (3 to 5 GB while a job runs, given back when the image model is released). The form starts on 768 px for that reason; see D24.

## Send later, usage, phone access, backup and sign-in (02:27 to 02:51, 24 Dec)

Five of the "if time remains" items, each in D33 to D37.

- **Send later.** A clock button beside Send queues a new conversation's first message for an hour's time, 1:00 or 9:00, as a one-off task with up to eight hours to run.
- **Usage.** Settings shows requests, tokens and model time per day, per model and per kind of work. Counts only.
- **Phone access.** A switch in Settings, off by default, a restart from the page, and a QR code with a one-time link.
- **Backup.** One encrypted file from Settings or `bin/bunker backup`; `bin/bunker restore` puts it back and keeps what was there.
- **Sign-in.** "Lock" signs this browser out; a password of the user's own replaces the generated one.
- **Fit labels.** Mixture-of-experts models are now recognised from names such as "35B-A3B", so they are labelled as running from the SSD instead of "overnight".

All of it was tried on a second Bunker with its own data folder on port 4100 (`BUNKER_HOME` and `BUNKER_PORT`), because the real one was busy downloading the slow-tier model and was not to be restarted.

Checks: hub 157 tests, web 28, governor 31, engines 46; type-checks clean.

Not checked: a real phone; the usage page with real numbers; restoring a backup on a different Mac.

## Summary loop guard, reference library, your voice, real-model checks (02:51 to 03:20, 24 Dec)

- **Summary loop guard.** A conversation that summarises itself three times with at most one real turn in between is refused a fourth summary, before any model is loaded (D20). Unit-tested; the loop itself was not reproduced end to end, so what the conversation shows when it is stopped has not been seen.
- **Library.** Helper files that some GGUF repositories carry beside the model (`imatrix.gguf`, `mtp-*`, `dflash-*`, anything under `MTP/`) are no longer offered as downloads.
- **Reference library.** `.zim` files in `~/Bunker/reference` are indexed by title, searchable and readable in Knowledge, and open to agents as `bunker_reference` (D38). A reader written from the published format; no real Kiwix file opened.
- **Your voice.** Models has a section that trains a copy of an installed MLX chat model on a folder of the user's own writing (D42).
- **`BUNKER.md`** at the root: what the app is, start and stop, the data folder, setup on a new Mac, limits.

Tried with the real 4B model on the second Bunker (the real engines and the model linked in, not copied):

- "How tall is Harrow Point Lighthouse and who was its engineer?" in Chat: one `bunker_reference` call, then "41 metres", "Maud Everleigh", from the test file's made-up article. 45 tokens a second.
- A three-step task in Work: the plan card appeared above the message box with three steps and ticked them off as the agent went ("2 of 3 done" when it finished; the model did not tick the last one).
- A LaTeX document in Chat: the Preview button appeared and showed the displayed formula typeset.
- A picture with a word and a number on a green background, attached in Chat: the model read the word, the number, and all three colours.

Found while doing it: the MLX engine's prompt cache on disk fills to its 4 GB cap in ordinary use (it was full on the real Bunker, and reached 1.2 GB on the second one in ten minutes). The cap was set on purpose, but it is 4 GB that the disk meter shows only as "used". The second Bunker's cache was deleted to keep free disk above the reserve while the slow-tier model downloaded.

Checks: hub 171 tests, knowledge 33, library 68, engines 47, web 28; type-checks clean.

**Added after that finding (03:25).** Settings, "This Mac", now has a "Conversation cache" row: how much disk the cache holds, its 4 GB limit, and "Clear". Clearing waits for the memory, stops the MLX engine, removes the files, and the engine starts again with the next request. Tried on the second Bunker: 171 MB shown, cleared to 0, model unloaded, the next question answered. Two tests.

## The slow tier, and what measuring it turned up (03:33 to 03:55, 24 Dec)

Gemma 4 26B-A4B (13.6 GB, larger than the 12.7 GB a model may use) was downloaded, with the 9B removed first to stay inside the disk reserve, and measured five ways (D39).

- **Loaded the way Bunker loaded everything, it did not work at all:** the GPU ran out of memory, every request failed, and 2.9 GB of other apps' memory went to swap. Models larger than memory are now mapped from the SSD and run by the CPU. Bare, that gives 12 to 14 tokens a second; in a Bunker chat, 4 to 7, with about a minute before the first answer of a conversation.
- **In Chat on the real Bunker:** the riddle answered correctly, three more riddles on request, and a reminder set through the reminder tool. Memory in use stayed near 11 GB of 16 and swap did not grow.
- **Gemma's context was over-counted about 48 times** and it was recorded as unable to call tools. Both fixed (D40). Its recommended context went from 4,096 tokens to 32,768.
- **Engine logs were being written over from the top** (D41). Fixed.
- **The model menu's rows** were one line tall with two lines in them. Fixed.
- The five reminders and tasks left by earlier tests were deleted so none fires while nobody is here.

Checks: governor 35 tests, engines 55, hub 174, web 28; type-checks clean.

One of the five measurements pushed swap from 5.0 to 7.3 GB before the guard stopped it, and the first pushed it from 3.8 to 6.7 GB. Both were the modes now ruled out. The apps that were swapped out will be slower for a moment when next used.

## What real runs turned up: voice, Models, swarms, history (03:55 to 04:35, 24 Dec)

Each feature built in the last stretch was used for real, through the app, and what went wrong was fixed.

- **Your voice, start to finish in the Models pane.** 120 made-up diary entries, Qwen3.5 4B: 7 min 47 s, a 2.2 GB model, listed in Models and in the model menu, writing in the diary's manner and still answering "Paris" and "144" plainly (D42). Fixed on the way: the finished report stayed after its model was deleted; the folder was shown in full instead of from `~`; the model menu stayed open over the message box after a choice.
- **Models pane.** A model's Tune panel closed itself whenever the list refreshed; the speed test reported the whole Mac's swap as if the test had caused it; the idle-time menu offered different choices from Settings. All fixed. A model folder copied in by hand is now found when the pane opens (`POST /models/rescan`), without a restart.
- **Speed test, Qwen3.5 9B, from the pane:** 27 tokens a second alone, 45 with two at once, first word in 0.18 s, a 3,500-token prompt read at 647 tokens a second, no swap growth. The 4B: 47 alone, 79 with two.
- **Swarms.** A run cut off by a restart was stored as failed with a raw connection error; it is now put down and resumed (D44). Critics failed on replies that were nearly right; the reader now mends those (D43): 2 usable replies of 3 before, 6 of 6 after.
- **Offline lock,** on the second Bunker: search and download refused with a plain message, the browser pane says it is off and why, agents lose their web tools and get them back when the lock comes off, agent commands lose the network.
- **Knowledge,** through the pane: a folder added with the picker, a question answered from the right passage in 0.6 s, a ChatGPT export imported from a file.
- **History search** showed raw Markdown and often not the matched word. Excerpts are now plain text starting just before the match.
- **Changes panel:** it kept showing the previous conversation's changes after a switch, and on a narrow window it covered the new conversation. Fixed.

Checks: hub 175 tests, swarm 129, engines 55, governor 35, knowledge 33, library 68, images 45, web 31; type-checks clean.

## Final pass on the real Bunker, from a cold start (04:35 to 05:25, 24 Dec)

The plan's verification list, run through the app on the final code with Qwen3.5 9B unless noted.

| Check                                            | Result                                                                                                                                                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat                                             | A train-times question answered correctly with a table; 26 tokens a second. Found again by a word in history search.                                                                                      |
| Code agent on a sample repository                | Ran the tests (asked first), read the file, proposed the one-line fix as a diff (asked first), re-ran the tests: all pass, 1 min 23 s. "Undo changes" put the bug back on disk; "Restore" fixed it again. |
| Work with the web                                | One search, one reminder set, the answer with its sources. The reminder fired on time and reached the Inbox.                                                                                              |
| Picture                                          | 768 pixels, 16 steps, 42 s. The chat model was moved out of memory first.                                                                                                                                 |
| Picture edit                                     | "Make it night with a full moon and stars, keep the boat": the same boat at night, 105 s.                                                                                                                 |
| Vote, four voters                                | 18 s, 4 of 4 for the same option, each with its reason.                                                                                                                                                   |
| Map and combine, five files of the sample folder | 12 s; both deadlines in date order and the total budget, all correct against the files.                                                                                                                   |
| Browser task                                     | "Open example.org and tell me the main heading": asked before each site, opened it, answered. MolmoWeb 2 at 41 tokens a second.                                                                           |
| Dictation and read-aloud                         | A 10.6 s recording transcribed in 2.4 s; a spoken sample made.                                                                                                                                            |
| Arena                                            | 4B and 9B on one question, in turn: 47 and 27 tokens a second, 16 s in all.                                                                                                                               |
| Data analysis                                    | A table read and a chart drawn from the sample spreadsheet in 1.2 s, confined to its folder.                                                                                                              |
| Maintain                                         | "Find the Gemma 4 that fits this Mac" answered from the model library with two names, sizes and memory needs, 1 min 4 s; nothing downloaded.                                                              |
| Preview                                          | A tip calculator written in Chat appeared in the preview while it was being written, and worked when finished.                                                                                            |
| Phone width, dark and light                      | Every pane usable at 375 pixels.                                                                                                                                                                          |
| Console                                          | No errors from the app on any of the 13 panes.                                                                                                                                                            |

Found and fixed during the pass:

- **The image worker held far more memory than it needs.** 12.3 GB at its peak during an edit, with 2 to 5 GB of other apps pushed to swap. A 1 GB limit on what MLX keeps brings that to 7.4 GB at about the same speed, and a full-size picture no longer touches swap (D24). This was the plan's "swap stays near zero" aim, missed until now.
- **Asked for a web page, the 9B model called the picture tool first.** The tool and the Chat instructions now say what counts as a picture; the same kind of request then went straight to the page.
- **Bunker's tools were shown by their internal names** ("Called `bunker_remind`"). They now read "Reminder", "Picture", "Memory" and so on.
- At phone width the picture sizes ran off the form; a folder path was shown in full instead of from `~`.

**Left as delivered.** Every test conversation, picture, swarm run, comparison, knowledge source, reminder, inbox entry and usage count was removed through the app, the test folders under `~/Bunker/files` were deleted, and the conversation cache was cleared. Kept: the eight models (21 GB), the engines and tools (3.6 GB), and the speed-test numbers for this Mac. The second Bunker used for testing is gone. After the clean-up, a first message in Chat was answered normally.

One thing a user may notice: a model may greet them by the Mac account's short name. The harness tells every model the folder it is working in, and that path contains the account name. Nothing is read from the user's files for this.

Not checked in this pass, and why: a backup of the real data (it was round-tripped on the second Bunker, and making one here would leave a "last backup" pointing at a deleted test file); the offline lock on the real Bunker (checked on the second, same code); the Mac's own notification banner for a reminder (the Inbox entry and the unread count were seen; the banner was not looked at); a real phone; a real Kiwix file; the memory-pressure notice in a real squeeze. The last three are covered by tests only.

## After the first build: six additions (24 to 25 Dec)

Asked for from a list of ten candidates. Each was built, checked in the running app, written up in `docs/DECISIONS.md` and pushed before the next was started.

| Addition                                                                    | Decision | How it was checked                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Charts and maths drawn inside the conversation                              | D49      | In the app with Qwen3.5 4B, light and dark: bars, two lines with a read-out, parts of a whole with its table, and a formula beside two prices in one answer.                                                                                           |
| The model looks at found pictures before they are shown                     | D50      | Whole searches timed with the looking inside them (9 to 16 s). It kept the one vacuum among six stored pictures. It also accepted a wrong part once: a 4B model judges loosely.                                                                        |
| Research on the web, with a report that cites its pages                     | D51      | Four real runs of 58 to 102 s, reading 5 to 12 pages each: from the Swarms pane, from Chat, and one scheduled a minute ahead whose report reached the Inbox.                                                                                           |
| A Mac app with a window and a menu-bar item                                 | D52      | Its self-test, with Bunker running and stopped, showed the Chat pane signed in and the right menu lines. Opened from a folder outside Documents it passed too.                                                                                         |
| Apple Reminders and Calendar                                                | D53      | 16 tests with a stand-in for macOS. The real helper answers in 0.55 s and reports both permissions as not yet asked. In Chat, "What's on my calendar tomorrow?" called the tool and told the user to connect in Settings.                              |
| Housekeeping: commit name, installer, a check on GitHub, OpenCode's updates | D54      | The installer run for real into a scratch folder; the copy started and served the app. A real merge of OpenCode's newest 344 changes in a throwaway copy: every package type-checks, every test passes, the app builds. On GitHub both workflows pass. |

**Left for the user, because each is a question macOS asks them and no one else may answer:**

- Opening `Bunker.app` from the Documents folder for the first time. macOS asks whether Bunker may use files in Documents; until it is allowed, the window waits.
- "Open at Login", in the menu-bar item's menu.
- Settings, Apple Reminders and Calendar: **Connect** for each. Everything after that permission (reading real events, writing, moving and removing real reminders) has run only against the stand-in.

**Left as it was found.** OpenCode's newest code was merged only in throwaway copies, to test the routine. Bunker itself is still on OpenCode v2.6.7; `bin/bunker upstream merge` takes the update when the user wants it.

**Test items left in the user's data:** two conversations from the research runs and one from the calendar question, four reports under `data/files/research`, four Web research runs on the Swarms board, one Inbox entry, and the pictures the searches found.
