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

In progress
- omlx 0.8.9 install from source (D5).
- Downloads: `unsloth/Qwen3.5-4B-GGUF` Q4_K_M (2.74 GB), then `mlx-community/Qwen3.5-9B-MLX-4bit` (5.98 GB). The link gives about 4 MB/s.
- Speed measurements of omlx and llama.cpp (need the two items above).

Open
- Commits use a local placeholder identity (`Bunker build <bunker@localhost>`) because this Mac has no git identity set. Change it with `git config user.name` and `git config user.email` in `bunker/` if you want your own on later commits.
