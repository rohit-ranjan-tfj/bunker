# Bunker

A private AI workspace that runs on your own Mac. Chat, work on documents, write code, make and find pictures, draw diagrams, drive a browser, run several agents on one job, and schedule tasks, all with models stored on your disk. Conversations and files never leave the machine, and with the offline lock on nothing does.

It is a web app: the Mac runs a small server, and you use it in a browser on the Mac or, over encrypted Wi-Fi, on your phone.

![Bunker's Chat pane showing real photos of a red panda, each with its author and licence](docs/images/chat-pictures.jpg)

![A diagram the local model wrote, drawn inside the conversation](docs/images/chat-diagram.jpg)

The photos in the first screenshot are from Wikimedia Commons: Mathias Appel (CC0), Bernard Landgraf (CC BY-SA 3.0), Ganga Raj Sunuwar and UnpetitproleX (CC BY-SA 4.0), Christian Mehlführer (CC BY 2.5).

## What it does

| Pane        | What it is for                                                                                                                                     |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat        | Conversation with a local model. It can search the web, show real pictures of things, make pictures, and draw diagrams, charts and maths in place. |
| Work        | An agent in a folder you choose: reads and writes documents, analyses spreadsheets with charts, uses the browser.                                  |
| Code        | A coding agent in a project folder: edits shown as diffs, a terminal, approvals, checkpoints you can go back to.                                   |
| Images      | Make and edit pictures with FLUX, with a gallery.                                                                                                  |
| Swarms      | Several small agents on one job: vote, map and combine, draft and critique, research, web research, explore then implement.                        |
| Arena       | One question to several models, answers side by side.                                                                                              |
| Browser     | An agent drives its own Chromium while you watch, and you can take over. It asks before sending a form or downloading.                             |
| Knowledge   | Your folders and old ChatGPT or Claude exports made searchable with citations; memories about you; an offline reference library.                   |
| Automations | Reminders and scheduled tasks. "Send later" queues slow work for the night.                                                                        |
| Inbox       | Results of scheduled work, and reminders that fired.                                                                                               |
| Maintain    | An agent that looks after Bunker itself: finds and installs models from a plain request, and makes small changes to this code.                     |
| Models      | Search Hugging Face, see every quantisation with its real size, download, delete, tune speed, run a speed test.                                    |
| Settings    | Appearance, privacy, other devices, sign-in, encrypted backup, notifications, voice, usage.                                                        |

Also built in:

- **Research with sources.** Ask for research and Bunker searches the web, reads about eight pages, and writes a report in which each claim links to the page it came from, with pictures and the list of sources. It can run at a set time and leave the report in the Inbox.
- **History** across every pane, with search, pin, rename and export.
- **Previews.** A web page, a document or a table an agent writes opens beside the conversation. Diagrams (Mermaid), drawings (SVG), charts of numbers, maths and pictures appear inside it.
- **Voice.** Dictation, read-aloud, and transcription of audio and video files.
- **Memory care.** One large model is in memory at a time; Bunker swaps models as you move between panes and says which ones fit your Mac.
- **Apple Reminders and Calendar.** Reminders you set in Bunker show up in Apple Reminders and on your phone, and "what's on tomorrow?" is answered from your calendar. You connect each one yourself in Settings.
- **A Mac app.** `bin/bunker app` builds Bunker.app: a window of its own and a menu-bar item with Start, Stop and Open at Login.
- **Phone access.** Other devices on your Wi-Fi reach Bunker over HTTPS, signed in by scanning a code.

## What you need

- A Mac with Apple silicon. Bunker was built and tested on a MacBook Air M5 with 16 GB of memory, on macOS 26.
- 16 GB of memory or more. About 12 GB of that can hold a model. Larger models run from the SSD, slowly.
- Free disk space: about 6 GB for the code and the programs Bunker runs, plus the models you choose. The two chat models are 8.5 GB together; everything listed under "First run" is 21 GB.
- [Homebrew](https://brew.sh), to install three tools.

## Set up on a Mac

One command does all of it. It needs [Homebrew](https://brew.sh) and nothing else:

```bash
curl -fsSL https://raw.githubusercontent.com/rohit-ranjan-tfj/bunker/bunker/bin/bunker-install | sh
```

It installs the tools that are missing (git, bun, uv, llama.cpp), puts Bunker in `~/Documents/Bunker`, installs the programs Bunker runs beside itself, and builds the app and `Bunker.app`. It never asks for your password, downloads no models, and is safe to run again. The script is [bin/bunker-install](bin/bunker-install): read it first if you like. To choose another folder: `curl … | BUNKER_DIR=~/Bunker sh`.

Then start it:

```bash
~/Documents/Bunker/bunker/bin/bunker open
```

That starts the server and opens the app in your browser, already signed in. The first time, macOS may ask whether Terminal may use the Documents folder. Allow it.

### The same by hand

Bunker keeps the code and its data side by side in one folder, so the whole setup can be moved or deleted as one thing.

```bash
mkdir -p ~/Documents/Bunker
cd ~/Documents/Bunker
git clone --depth 1 https://github.com/rohit-ranjan-tfj/bunker.git bunker
cd bunker
```

`--depth 1` skips the project's history, which is about 1 GB; leave it out if you want the history.

Install the tools, then Bunker's own parts:

```bash
brew install bun llama.cpp uv
bun install
bin/bunker setup all
bin/bunker build
bin/bunker app
```

`bin/bunker setup all` installs the programs Bunker runs beside itself, all inside the `data` folder: the model server (omlx), speech, the image generator (mflux), the agents' browser (Chromium) and Python for data analysis. It needs no administrator password and downloads about 4 GB, so give it a while. `bin/bunker setup` on its own shows what is installed and what is missing.

## First run

1. Open **Models** and download a chat model. The label on each one says whether it fits your memory.
2. Open **Chat** and ask something.

The set this project was built and tested with, on 16 GB:

| For                   | Model                             | Size   |
| --------------------- | --------------------------------- | ------ |
| Chat, quick           | Qwen3.5 4B (MLX, 4-bit)           | 2.9 GB |
| Chat and code, better | Qwen3.5 9B (MLX, 4-bit)           | 5.6 GB |
| Browser agent         | MolmoWeb 2 4B (GGUF)              | 3.2 GB |
| Pictures              | FLUX 3 Image Klein (mflux, 4-bit) | 5.0 GB |
| Your documents        | EmbeddingGemma 2, Qwen3-Reranker  | 1.5 GB |
| Voice                 | Parakeet 0.6B, Kokoro 82M         | 2.7 GB |

Things to try in Chat once a model is there:

- "Show me what a red panda looks like." Real pictures appear in the conversation, each with where it comes from. A model that can see looks at them first and leaves out the ones that are not a red panda.
- "Draw a diagram of how a heat pump works." The diagram is drawn in place.
- "Chart my monthly budget: rent 1400, food 520, transport 180." A chart appears in the conversation, with the numbers one click away as a table.
- "Research whether standing desks are good for your health, and give me a report." About two minutes later a report appears with its sources linked, pictures from the pages, and a short summary.
- "Make a picture of a lighthouse in a storm." The image model paints one in a minute or two.
- "Remind me at 6 pm to call the bank." With Apple Reminders connected in Settings, it is on your phone too.
- "What's on tomorrow?" Once Calendar is connected in Settings.

## Every day

```bash
bin/bunker start      # start in the background
bin/bunker open       # start if needed, and open the app signed in
bin/bunker status
bin/bunker stop       # stop it, and every model it has loaded
bin/bunker restart
bin/bunker logs
```

The app is at `http://127.0.0.1:4096`, an address that only answers the Mac itself.

### As a Mac app

```bash
bin/bunker app
```

builds `Bunker.app` beside the code folder in about half a minute. It needs Apple's command-line tools (`xcode-select --install`) and downloads nothing. Double-click it and Bunker starts and opens in a window of its own. Drag it to the Dock or to Applications if you like; it remembers where the code is.

- A dome in the menu bar shows whether Bunker is running, which model is in memory and how much memory is in use. Its menu has Open, Start, Stop and Restart.
- Closing the window leaves Bunker running, so reminders, schedules and phone access go on. **Quit and Stop Bunker** frees the memory; **Quit, Keep Bunker Running** quits the app alone.
- **Open at Login** in that menu starts Bunker when you sign in to the Mac. It is off until you choose it.
- The first time, macOS asks whether Bunker may use files in your Documents folder if that is where the Bunker folder is. Choose Allow. The app is signed for this Mac only, so macOS can ask again after you build it again.
- Links to other sites open in your browser. Reminders still arrive as Mac notifications.

Without the app, Bunker does not start at login; add `bin/bunker start` to your login items if you want that.

## On your phone

In **Settings, Other devices**, switch on access for other devices. Two codes appear:

1. **Trust this Mac**, once per device. Bunker made a certificate of its own on your Mac. The first code opens a page that gives your phone that certificate and says how to install it.
2. **Pair.** The second code signs the phone in. It works once, and for five minutes.

After that the phone opens `https://<your Mac's name>.local:4097` whenever it is on the same Wi-Fi. The connection is encrypted, and the certificate can only vouch for home-network addresses, never for a site on the internet.

## Privacy

Models run on the Mac, and conversations, files and pictures stay in the `data` folder. What can go out, and only when you allow it:

| What                                                 | Goes to                                                          | When                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------- |
| Model search and downloads                           | Hugging Face                                                     | When you search or download in the Models pane          |
| Web search words                                     | DuckDuckGo                                                       | When an agent searches the web                          |
| Picture search words                                 | DuckDuckGo, Wikimedia                                            | When an agent looks for real pictures                   |
| A request naming Bunker, nothing else                | Up to eight sites that search finds                              | To fetch the picture each page shows                    |
| Research: search words, then a request naming Bunker | DuckDuckGo, then up to 24 pages the searches find                | When you ask for research or start a Web research swarm |
| Addresses of pages                                   | The sites themselves                                             | When an agent opens a page; it asks first by default    |
| Copies of reminders you set in Bunker                | Apple Reminders on this Mac, and from there iCloud if you use it | After you connect Reminders in Settings                 |

**Settings, Privacy** has one switch for what agents may do on the web (off, ask every time, search freely, or free) and an **offline lock** that blocks all of the above at once. Commands an agent runs are confined by the macOS sandbox to the conversation's folder.

## Move it, back it up, update it

- **Backup.** Settings, or `bin/bunker backup [folder]`, writes one encrypted file with conversations, memories, settings, schedules and files. Models and tools are not in it. `bin/bunker restore <file>` puts it back.
- **Another Mac.** Set Bunker up there as above, then restore a backup from the old Mac. Download the models again in the Models pane, or copy the `data/models` folder across.
- **Move the folder.** Stop Bunker, move the outer `Bunker` folder, start it again.
- **Update.** `git pull`, then `bun install`, `bin/bunker build` and `bin/bunker restart`.
- **OpenCode's updates.** Bunker is a fork of OpenCode, which keeps moving. `bin/bunker upstream` says how far behind Bunker is, `bin/bunker upstream try` shows what an update would take without changing anything, and `bin/bunker upstream merge` does it on a branch of its own and runs the checks. See [BUNKER.md](BUNKER.md).
- **Checks.** `bin/bunker check` runs the types and tests of Bunker's packages. GitHub runs the same on every push.

## Where everything is

```
Bunker/            the one folder that holds the whole setup
  bunker/          the code (this repository); bin/bunker is here
  Bunker.app       the Mac app, once you have built it with bin/bunker app
  data/            everything Bunker keeps; never part of the repository
    models/        weights (the large part)
    db/            settings, schedules, knowledge index, usage
    files/         what agents make and find: chat, work, code, pictures
    state/         conversations, the password, the certificate for other devices
    tools/         the engines and their Python environments
    logs/
```

Set `BUNKER_HOME` to keep the data somewhere else and `BUNKER_PORT` for another port.

## What to expect

- Small models make mistakes. A 4B model is quick and good for chat, summaries and simple tool use. Coding agents on models this size fail often; a 9B model does better and is slower.
- On a MacBook Air M5: Qwen3.5 4B writes about 47 tokens a second (some 35 words) and Qwen3.5 9B about 27. A made picture takes one to two and a half minutes.
- Browser agents are slow and sometimes click the wrong thing.
- A research report is as good as the pages it found and the small model that read them. Each claim links to its page so you can check it; a claim often rests on a single page.
- Real pictures come from Wikimedia and from the pages a web search finds. Big shops turn programs away some of the time, and some pages offer a title card where you hoped for a photo. A model that can see (Qwen3.5 can) looks at each picture before it is shown and leaves out title cards and wrong pictures, which adds two to five seconds; it is a small model and is sometimes wrong. Google's picture search is not used: Google has closed its search service for programs to new users, and its pages forbid programs. Wikimedia allows only a few searches a minute.
- A Mac without a fan slows down on long jobs as it warms.

## More

- [BUNKER.md](BUNKER.md) is the full guide: every pane, models and memory, privacy, backup, the password, other devices.
- [docs/DECISIONS.md](docs/DECISIONS.md) says why things are the way they are, and [docs/BUILD_LOG.md](docs/BUILD_LOG.md) what was built and checked.
- Working on the code: Bunker's own packages are `packages/web`, `hub`, `engines`, `governor`, `library`, `swarm`, `browser`, `smallmodel`, `images`, `knowledge`, `kit`, `session-ui` and `compat`. Checks run per package with `bun run typecheck` and `bun test`.

## Credits and licence

Bunker is a fork of [OpenCode](https://github.com/anomalyco/opencode) (MIT), whose agent harness, server and protocol it builds on. Every change to an OpenCode file is listed in [docs/PATCHES.md](docs/PATCHES.md), so its releases can still be merged.

It runs models with [omlx](https://github.com/jundot/omlx) and [llama.cpp](https://github.com/ggml-org/llama.cpp), makes pictures with [mflux](https://github.com/filipstrand/mflux), and drives a browser with [Playwright](https://playwright.dev). Each model you download has a licence of its own, shown on its Hugging Face page.

The code is under the [MIT licence](LICENSE).
