# Bunker

A private AI workspace that runs on this Mac and nowhere else. Chat, work on files, write code, make pictures, drive a browser, run several agents at once, schedule tasks, search your own documents: all with models stored on this disk. With the offline lock on, nothing leaves the machine.

Bunker is a fork of [OpenCode](https://github.com/anomalyco/opencode) (MIT, tag `v2.6.7`). The harness, server and protocol are OpenCode's; the web app, the model engines, the library, and everything listed under "Panes" below are Bunker's own packages in the same repository.

## Start and stop

```bash
bin/bunker start      # start the server in the background
bin/bunker open       # open the app in your browser, signed in
bin/bunker status
bin/bunker stop
bin/bunker restart
bin/bunker logs
bin/bunker build      # rebuild the web app after changing its code
bin/bunker app        # build Bunker.app, the Mac app
```

The app is at `http://127.0.0.1:4096`, and that address only ever answers this Mac. Other devices come in over HTTPS on the next port once you switch on "Other devices" in Settings.

**The Mac app.** `bin/bunker app` builds `Bunker.app` beside the code folder (source in `mac/`, about half a minute, nothing downloaded). Double-click it: Bunker starts and opens in its own window. The dome in the menu bar shows whether Bunker is running, the model in memory and the memory in use, and has Open, Start, Stop, Restart and **Open at Login**, which is off until you choose it. Closing the window leaves Bunker running. "Quit and Stop Bunker" frees the memory; "Quit, Keep Bunker Running" quits the app alone. The first time, macOS asks whether Bunker may use files in your Documents folder (Bunker's folder is there): choose Allow. Because the app is signed for this Mac only, macOS can ask again after a rebuild. If the app is moved away from the code folder it uses the folder it was built from; build it again after moving the code.

Without the app, Bunker does not start at login. Add `bin/bunker start` to your login items if you want that.

## Panes

| Pane        | What it is for                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat        | Conversation. No access to your files. Can search the web, show real pictures and make pictures if you allow it; pictures, diagrams, charts and maths appear in the chat. |
| Work        | An agent in a folder you choose: reads and writes documents, analyses spreadsheets, uses the browser.                                                                     |
| Code        | The same for source code: edits with diffs, a terminal, approvals, checkpoints you can go back to.                                                                        |
| Images      | Make and edit pictures (FLUX), with a gallery.                                                                                                                            |
| Swarms      | Several small agents on one job: vote, map and combine, draft and critique, research, web research, explore then implement. A run cut off by a restart can be resumed.    |
| Arena       | One question to several models, side by side.                                                                                                                             |
| Browser     | An agent drives its own Chromium. You watch, and can take over.                                                                                                           |
| Knowledge   | Folders and old ChatGPT or Claude conversations made searchable; memories; the offline reference library.                                                                 |
| Automations | Reminders and scheduled tasks. "Send later" in any new conversation queues work for the night.                                                                            |
| Inbox       | Results of scheduled work, and reminders that fired.                                                                                                                      |
| Maintain    | An agent that looks after Bunker itself: finds and installs models, makes small changes to this code.                                                                     |
| Models      | Search, download with every quantisation and its real size, delete, speed settings, benchmarks, "Your voice".                                                             |
| Settings    | Appearance, privacy, other devices, sign-in, backup, notifications, voice, usage.                                                                                         |

## Models and memory

This Mac has 16 GB. About 12 GB of that can hold a model, and one large model is loaded at a time; Bunker swaps them as you move between panes. Each model in the library carries a label:

- **Fits**, **Tight**: runs in memory.
- **Runs from SSD**: larger than memory. Works for mixture-of-experts models, slowly.
- **Overnight**: far larger than memory. For "Send later" only.

Two engines run the models, as separate programs Bunker starts and stops: omlx for MLX models, llama.cpp for GGUF. Pictures use mflux. All three live in `data/tools`.

Things worth knowing in the Models pane:

- **Tune** on an installed model sets its context size, how many requests it serves at once, and how long it stays in memory when idle. The presets (Quick, Balanced, Team) are starting points; **Speed test** measures this Mac and keeps the numbers.
- **A model folder you copy in by hand** under `data/models` is found the next time the pane opens.
- **Your voice** trains a copy of a small MLX model on a folder of your own writing, in about eight minutes for a 4B model. It learns manner, not facts.
- **Conversation cache** (Settings, This Mac): the MLX engine keeps up to 4 GB on disk so long conversations restart quickly. "Clear" empties it.

Pictures take about 50 seconds at 768 pixels and a minute and a half at 1024; an edit takes two to four minutes. The chat model leaves memory while a picture is made and loads again with your next message.

## Where everything is

```
Bunker/            the one folder that holds the whole setup (yours is in Documents)
  bunker/          the code; `bin/bunker` is here
  data/            everything Bunker keeps:
    models/        weights (the large part)
    db/            Bunker's databases: settings, schedules, knowledge index, usage
    files/         what agents make and find: chat, work, code, images, found pictures, imports
    reference/     offline reference files (.zim) you put here
    state/         the server's own state, including conversations and the password
    tools/         engines and their Python environments
    logs/
    backups/       default place for backups
```

The data folder is the `data` folder beside the code folder, so the two move together: stop Bunker, move the outer folder, start it again. Conversations keep the folder they were started in, so after a move pick the folder again in an old Work or Code conversation. Set `BUNKER_HOME` to use another folder, and `BUNKER_PORT` for another port. A second Bunker with its own folder and port can run beside the first.

## Privacy

- **Offline lock** (Settings): blocks model search and downloads, web tools for agents, and the browser pane.
- **Internet for agents**: off, ask every time, search freely but ask before opening a page (default), or free.
- **Confined commands**: commands an agent runs can write only inside the conversation's folder and temporary folders, and cannot read Bunker's keys. Uses the macOS sandbox.
- **Real pictures** an agent shows you come from two places: Wikimedia (Commons and Wikipedia), and the pages an ordinary web search finds, each of which names a picture of its own (shops, makers, news sites). Only the search words go out, to DuckDuckGo and Wikimedia. The pages found, eight at most, are opened with nothing but Bunker's name: no cookies and no search words. Bunker keeps to each site's rules for programs and skips a site that turns it away, so Amazon and other big shops give a picture only some of the time. Google's picture search is not used: Google has closed its search service for programs to new users, and its pages forbid programs. Bunker fetches the pictures itself and keeps them in `data/files/found`, so the app never loads anything from another machine. When the model in memory can see pictures, it looks at each one on this Mac before it is shown, leaves out title cards and pictures of something else, and describes what is in them; this adds two to five seconds. Wikimedia allows a program that does not say who runs it only a few requests a minute; to raise that, start Bunker with `BUNKER_CONTACT` set to an email or web address of yours, which is then sent with each picture search.
- **Research on the web.** Ask for research or a report in Chat or Work ("research … and give me a report"), or start **Web research** on the Swarms pane. Bunker makes up to four searches, opens about eight of the pages they find, and writes a report whose every claim links to the page it came from, with the pages' own pictures and the list of sources. It takes one and a half to two minutes with a small model. The report appears in the conversation and is kept in `data/files/research`. On the Swarms pane, **Later…** runs it at a time you give, once or repeating, and puts the report in the Inbox. What goes out: the search words, to DuckDuckGo, and a request naming Bunker and nothing else to each page opened. Bunker keeps to each site's rules for programs. With the web set to "ask every time" you are asked before a run starts; with the web off there is none.
- **Apple Reminders and Calendar** (Settings; needs the Mac app). Press **Connect** for Reminders and for Calendar: macOS asks you once for each, and the answer is yours. After that a reminder you set in Bunker ("remind me at 6 to call the bank") also appears in Apple Reminders, and on your phone if Reminders is in iCloud; cancel it in Bunker and the copy goes. Ask "what's on tomorrow?" and an agent reads your calendar and the reminders due. Bunker reads the calendar and never writes to it, touches only the reminders it made, and does not notice a reminder ticked off on the phone. All of it happens on this Mac; iCloud does the carrying, as it does for the Reminders app itself.
- Bunker makes no calls of its own except to Hugging Face when you search or download models.

## Backup, lock, other devices

- **Backup** (Settings, or `bin/bunker backup [folder]`): one encrypted file with conversations, memories, the knowledge index, settings, schedules and files. Not models, tools or the reference folder. The passphrase is not stored; without it the file cannot be opened. `bin/bunker restore <file>` puts one back with Bunker stopped, and moves what was there into a `before-restore-…` folder.
- **Lock** (Settings, Sign-in): signs a browser out. Setting a password of your own signs out every browser and device.
- **Other devices** (Settings): lets a phone or tablet on the same Wi-Fi open Bunker at `https://<this Mac's name>.local:4097`. The connection is encrypted. Two steps, each with a code to scan:
  1. **Trust this Mac, once per device.** Bunker made a certificate authority of its own on this Mac. The first code opens a plain page (port 4098) that hands the device that certificate and says how to install it. Compare the fingerprint the device shows with the one in Settings. The certificate can only vouch for `.local` names and home-network addresses, never for a site on the internet.
  2. **Pair.** The second code is a link that signs the device in. It works once, and for five minutes.
     The certificate and its key are in `data/state/tls`. Deleting that folder makes Bunker create a new authority, and every device has to trust the new one.
- **The Bunker password** is what the server asks for before it answers anything. Bunker made a long random one at first start (`data/state/dev-password`, readable by your Mac account only). You rarely type it: `bin/bunker open` and the pairing codes sign a browser in without it. Settings, Sign-in replaces it with one of your own.

## A new Mac

With Homebrew installed, one command sets all of it up in `~/Documents/Bunker`:

```bash
curl -fsSL https://raw.githubusercontent.com/rohit-ranjan-tfj/bunker/bunker/bin/bunker-install | sh
```

It is `bin/bunker-install`, and it does these, skipping what is already done:

```bash
brew install bun llama.cpp uv
bun install
bin/bunker setup all      # engines, speech, pictures, the agents' browser, data analysis
bin/bunker build
bin/bunker app            # Bunker.app, for the Finder
```

`BUNKER_DIR` chooses another folder, `BUNKER_HISTORY=1` clones the whole history (needed for merging OpenCode's updates), and `BUNKER_SKIP=tools,app` leaves steps out.

`bin/bunker setup check` shows what is installed. Models are downloaded from the Models pane. To bring your data across, make a backup on the old Mac and restore it on the new one.

## Working on the code

- New code is in `packages/web`, `hub`, `engines`, `governor`, `library`, `swarm`, `browser`, `smallmodel`, `images`, `knowledge`, `kit`, `session-ui`, `compat`.
- Every change to an upstream file is listed in `docs/PATCHES.md`, so upstream releases can still be merged.
- Checks run per package: `bun run typecheck` and `bun test` inside the package (`bun test src` in `packages/web`). `bin/bunker check` runs them all, and `bin/bunker check hub web` only those two.
- GitHub runs `bin/bunker check` and builds the app on every push to `bunker` (`.github/workflows/bunker.yml`, on Linux). A second workflow, `bunker-mac.yml`, runs the checks on a Mac (all but the browser package's tests) and compiles the Mac app; it runs when files under `mac/` change, or when you start it by hand on GitHub (Actions, "Bunker on a Mac", Run workflow). GitHub's Mac runners are scarce and slow, which is why it is not on every push. OpenCode's own workflows (releases, deploys, bots) are not kept in this fork.
- Commits carry the name and address in this copy's Git settings. To keep your own address out of a public repository, use the private one GitHub gives you (GitHub, Settings, Emails): `git config user.name "Your Name"` and `git config user.email "<number>+<login>@users.noreply.github.com"`, run inside the code folder.
- Why things are the way they are: `docs/DECISIONS.md`. What was built when, and what was checked: `docs/BUILD_LOG.md`.
- The Maintain pane can make small changes for you; it runs the checks and asks before it edits.

## OpenCode's updates

Bunker is a fork of OpenCode (`github.com/anomalyco/opencode`), based on its release `v2.6.7`. OpenCode keeps moving, and its fixes to the parts Bunker uses (the agent loop, sessions, tools, the server) are worth having. Bunker's own code is in packages of its own, so an update is an ordinary Git merge.

```bash
bin/bunker upstream              # fetch OpenCode; how far behind is Bunker?
bin/bunker upstream try          # a trial merge that changes nothing: what would need your hand?
bin/bunker upstream merge        # the merge, on a new branch, then the checks and a build
```

Each takes a release (`v2.7.0`) or `dev` for OpenCode's newest code. Left out, it is the newest release, or `dev` when Bunker already has that release.

- Where both sides changed a file and the answer is always the same, it is settled without asking: OpenCode's workflows and `.opencode` folder stay removed, Bunker's `README.md` and `AGENTS.md` stay (OpenCode's guide goes to `docs/upstream/AGENTS.md`), version numbers and `CHANGELOG.md` follow OpenCode, and `bun.lock` is OpenCode's with Bunker's packages added back by `bun install`.
- Anything else is listed for you. These are the files in `docs/PATCHES.md`, which says why Bunker changed each. Settle them by hand, or open the code folder in Maintain or another coding agent and ask it to. Then `git add` them and run `bin/bunker upstream finish`.
- The merge is on a branch called `update-<release>`. Try the app from it (`bin/bunker restart`); when it is right, `git switch bunker && git merge --ff-only update-<release> && git push`. To give up, `git merge --abort` (if it stopped part-way), `git switch bunker`, and delete the branch.
- Nothing is pushed by these commands. A copy cloned with `--depth 1` has no history to merge with: `git fetch --unshallow` first.
- How often: when OpenCode makes a release you want, or once a month. Small, regular merges are easier than one large one.

## What to expect

- Small models make mistakes. A 4B model answers quickly and is good for chat, summaries and simple tool use. Coding agents on models this size fail often; the 9B does better and is slower.
- Browser agents are slow and sometimes click the wrong thing. They ask before submitting a form or downloading.
- A swarm of small agents is a way to get breadth, not depth. Measured here: four voters in 18 seconds, five files read and combined in 12.
- Speeds on this Mac: Qwen3.5 4B about 47 tokens a second (79 with two requests at once), Qwen3.5 9B about 27 (45 with two). A model larger than memory runs from the SSD: Gemma 4 26B wrote 4 to 7 tokens a second in Chat, and its first answer began after about a minute.
- The Mac has no fan. Long jobs slow down as it warms.
