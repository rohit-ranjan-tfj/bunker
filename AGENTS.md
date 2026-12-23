# Bunker

A private AI workspace that runs on one Mac. It is a fork of OpenCode; Bunker's own code is in these packages:

- `packages/web` the app (SolidJS). Panes are in `src/<pane>/`, shared styles in `src/shell/shell.css`.
- `packages/hub` Bunker's own server routes, agents and tools. The model list people pick from is `src/catalog.ts`.
- `packages/engines`, `governor`, `library`, `smallmodel`, `images`, `swarm`, `browser` one job each.
- `packages/core`, `server`, `protocol`, `client` come from OpenCode. Change them only when nothing else works, and list the change in `docs/PATCHES.md`.

Rules:

- Find the place with a search, then read only the lines around it. Files are long.
- Keep changes small. Do not reformat or rename what you were not asked to change.
- TypeScript, no semicolons, lines up to 120 characters. No `any`, no `else`, `const` over `let`, no `try`/`catch` where `.catch()` does.
- Text people read is plain and specific: say what happens, no jargon.
- Run tests inside a package (`bun test` in `packages/<name>`), never from the top folder.
- After a change, run the check and fix what it reports.

The longer guide for the OpenCode parts is `docs/upstream/AGENTS.md`. Decisions are in `docs/DECISIONS.md`.
