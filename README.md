<p align="center">
  <img src="docs/assets/banner.png" alt="Who ate my tokens? Know when it gets dark. For T3 Code, Claude Code and Codex" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-17304a"></a>
  <img alt="Rust" src="https://img.shields.io/badge/built%20with-Rust-c45d61">
  <img alt="macOS, Linux and Windows" src="https://img.shields.io/badge/macOS%20Linux%20Windows-supported-235066">
  <img alt="Local only" src="https://img.shields.io/badge/data-stays%20local-3f7284">
</p>

# Who Ate My Tokens

*Your agents, caught snacking live.*

A local companion for T3 Code, read-only unless you turn on [control mode](docs/control-mode.md). See what your agents are doing, what needs you, and what it cost. WAMT also reads Claude Code and Codex usage for limits, history and API-equivalent costs. One Rust binary serves five dashboard views and the data stays on your machine.

Open it at <http://127.0.0.1:7317> once it is running.
New to WAMT? Read the [user guide](docs/guide.md).

## Screenshots

The dashboard is one control room with five views: Now, Agents, Spend, PRs and Board. These demo screenshots use built-in demo data only, with fictional projects such as acme-api, acme-web, docs-site and infra.

| | |
|---|---|
| ![Now in the light theme](docs/screenshots/now-light.webp)<br>**Now** answers what needs you, what is running, and what happened recently. | ![Now in the dark theme](docs/screenshots/now-dark.webp)<br>**Now** after dark answers the same questions in the dark theme. |
| ![Agents showing the agent that waits for you](docs/screenshots/agents-light.webp)<br>**Agents** answers who is in a family, what each agent is doing, and what it used. | ![Agents in the dark theme](docs/screenshots/agents-dark.webp)<br>**Agents** after dark shows the same family and selected agent. |
| ![Board grouped by project](docs/screenshots/board-light.webp)<br>**Board** answers where work sits by project: working, waiting, in review, done or error. | ![Board in the dark theme](docs/screenshots/board-dark.webp)<br>**Board** after dark shows the same project lanes. |
| ![Pull requests grouped by project](docs/screenshots/prs-light.webp)<br>**PRs** answers which pull requests were recorded, by project and state. | ![Pull requests in the dark theme](docs/screenshots/prs-dark.webp)<br>**PRs** after dark shows the same recorded pull requests. |
| ![Spend Overview with the week as seven skies and the weekly limit](docs/screenshots/spend-light.webp)<br>**Spend** answers what tokens were used, what the plate and forecast say, and what it cost. | ![Spend Overview in the dark theme](docs/screenshots/spend-dark.webp)<br>**Spend** after dark shows the same week and weekly limit. |
| ![Now on a phone in the light theme](docs/screenshots/now-mobile-light.webp)<br>**Now** at companion width stacks the same panels and moves the tabs to the bottom. | ![Now on a phone in the dark theme](docs/screenshots/now-mobile-dark.webp)<br>**Now** at companion width after dark keeps the same stack. |

## Features

### Now and Agents

- **Now** opens at `#/now`. Running work is grouped by project and lead. Needs you keeps waiting requests and errors up to six hours old, until the thread succeeds or you dismiss the ticket. Each card names its kind (question, approval, waiting or error), and Open in T3 goes straight to the thread; Dismiss sits in the card's more menu. Dismissals and the Recent filter are saved in this browser.
- **Agents** opens at `#/agents`. On a desktop it first shows the agent that needs you, or else the first working agent. Pick a family, search titles or switch between Running and History. Opening an agent keeps your tab and offers the other one when the agent is listed there. Select a row or use Up, Down and Enter. The selected agent's details include ancestry, today's timeline, recorded lifetime tokens and, when there are any, helpers, pull requests and milestones. On a phone, details open as a bottom sheet.
- Agent URLs include the family and agent IDs and work with browser Back. Open drill-down shows the thread's runs, tool counts, subagents and a 10-minute token timeline. Open in T3 uses the local desktop link when the T3 environment ID is available.
- The tab title counts what needs you: waiting requests, errors and met alert rules. Recent defaults to Milestones. Quiet projects share a collapsed group, and Unfiled holds work without a project. The main tabs move to the bottom on a phone.

### Spend

Open `#/spend` for token usage and costs from Claude Code and Codex transcripts, including sessions outside T3. Overview, Live, Days, When, Diet, Projects and Ledger have their own `#/spend/<tab>` links. Press `/` to jump to the Live filter. A status line under every Spend tab says WAMT is read-only and reports its memory and its CPU as a percentage of the whole machine, with a one-minute average and recent peak. Every total names its scope: the header counts T3's own turn records, while Spend counts Claude Code and Codex transcripts, including cache reads and sessions outside T3. An unknown view or tab shows a one-line notice and opens the nearest real page.

- A 5-hour plate with a run-out forecast from the last 30 minutes, plus Codex's own limit line.
- A weekly meter. When Claude Code's status line reports `rate_limits`, those numbers become the hero percentage and reset time; the local estimate is shown alongside.
- A manual "Calibrate from /usage" fallback, kept only in this browser, for stale or missing reports.

### PRs and Board

- **PRs** at `#/prs` groups locally recorded pull requests by project. Rows show the recorded state, link to the first known thread to link the PR and say what that agent is doing now. Badges show the checks and review state T3 last recorded. Chips filter by Open, Merged, Closed, State unavailable, Failing checks or Needs review, and `#/prs?state=open` links straight to a filter. The browser link appears when T3 recorded a usable URL.
- **Board** at `#/board` groups working agents, waits, reviews, completed work and errors into project lanes. Show filters Done and Error to today or seven calendar days, and Seven days marks the cards from before today. Filter cards by title, project or lead; press `/` to jump to the filter. Its cards open agent details. With control mode on, the Board also offers New task.

### History and cost

- Today against yesterday and the day before, then the week so far and a compact 30-day strip stacked by model family.
- PRs with CI checks and review states, spoiled leftovers (requests that rebuilt over 50K tokens of expired cache), and API-equivalent dollars at list prices.
- "Who ate it, by project" rolls 30 days up by T3 project title, or by working-folder name outside T3.
- "Copy yesterday", "Copy today" and "Download CSV" for standups and spreadsheets.

### Saving tokens

- Cost advice for today and the two days before: heavy contexts, too many sessions at once, marathon sessions, Opus subagents, spoiled cache and the note-taker's share. Each tip says what to do, projects what it saves a week and explains the figure in a tooltip. It names the threads behind it, and a T3 thread's name opens its day. No message content is read.

### Alerts

- Alert rules decide what counts as needing you: an agent waiting too long, failing twice in a row, a context 85% full, the plate 80% eaten, or a project over its daily token budget. Set the numbers on Now; what is met shows under Needs you.
- "Notify me" sends each rule's alert to the desktop once, plus a cache about to go cold, one thread eating over 25% of the plate in 30 minutes, the plate running out before reset, the weekly meter passing 80%, a day at twice your usual pace, and a summary after 20:00. At phone width the button is a bell icon.

### Sharing

- A tiny `/api/brief` JSON summary for a menu-bar plugin or status line.
- Screenshots can be taken safely with demo mode: open `/?demo` and the page loads synthetic fixtures instead of any live data.

## Quick start

```sh
cargo build --release
scripts/wamt start
scripts/wamt open
scripts/wamt login on        # optional: start at login, low priority
scripts/wamt statusline on   # optional: show the plate in Claude Code
```

On macOS, `brew install bankerneel/tap/wamt` installs a prebuilt bottle on Apple Silicon with macOS 15, 26 or 27 and builds from source where no compatible bottle is available, then run `wamt`. On Windows, run the release installer in PowerShell (`irm https://github.com/bankerneel/wamt/releases/latest/download/install.ps1 | iex`), which verifies the ZIP checksum and puts `wamt` on your user PATH; run `wamt` to start. Downloads on the [latest release](https://github.com/bankerneel/wamt/releases/latest) cover all three platforms.

Other commands:

```sh
scripts/wamt status          # pid, memory, CPU
scripts/wamt logs            # last log lines
scripts/wamt stop
scripts/wamt restart
scripts/wamt update          # test in Docker, rebuild, restart, health-check
scripts/wamt update --no-docker
scripts/wamt login off
scripts/wamt login status
scripts/wamt statusline off
scripts/wamt statusline status
```

With the login item on, `start`, `stop` and `restart` go through launchd; `stop` keeps it stopped until next login. Stopping loses nothing: the next start reads only what changed since.

## Requirements

- macOS, Linux and Windows all run the server. The launcher extras differ: launchd login item and menu-bar plugin are macOS-only, the status line wrapper is a shell script, and Windows gets `install.ps1` with each release (no admin, user PATH only).
- Install options: Homebrew on macOS (`brew install bankerneel/tap/wamt`, prebuilt bottles on Apple Silicon for macOS 15, 26 and 27, and a source build where no compatible bottle is available), the Windows installer `install.ps1`, a binary from the [latest release](https://github.com/bankerneel/wamt/releases/latest), or build from source with Rust stable.
- T3 Code and/or Claude Code and/or Codex installed. Any one of them is enough; the dashboard shows what is present and says so when a source is unavailable.

## Configuration

Every setting is an environment variable. Defaults that start with `~` use your home folder. Environment variable paths are used as supplied.

| Variable | Default | What it does |
|---|---|---|
| `WAMT_BIND` | `127.0.0.1:7317` | Address and port. Keep it on loopback. |
| `WAMT_T3_DB` | `~/.t3/userdata/statev2.sqlite` | T3 Code SQLite database, always opened read-only. |
| `WAMT_CLAUDE_ROOT` | `~/.claude/projects` | Root of Claude Code's JSONL transcripts. |
| `WAMT_CODEX_ROOT` | `~/.codex/sessions` | Root of Codex session files. Recent files in the sibling `archived_sessions` folder are read too. |
| `WAMT_STATE` | `.state` | Where the small cache files and log are written. |
| `WAMT_UI` | unset (page compiled in) | Serve the page from a file instead, for UI development. |
| `WAMT_ALLOW_HOSTS` | empty | Comma-separated extra `Host` values to accept, for containers. |
| `WAMT_UTC_OFFSET_MIN` | machine local offset | Override the UTC offset in minutes, mainly for tests. |

The launcher also reads `WAMT_STATE`, `WAMT_URL` (probe URL, default `http://127.0.0.1:7317`) and `WAMT_DRY_RUN=1` (print steps without running them).

## Privacy and security

- Read-only on `~/.t3`, `~/.claude` and `~/.codex`. The T3 database is opened in SQLite `mode=ro` with short read transactions; transcripts are read from the last byte seen, without filling the page cache. No source is written to, locked or copied. Nothing under `~/.t3/userdata/secrets` is read.
- Metadata only: titles, models, statuses, tool names, times and token counts. Message text, tool inputs and outputs, commands and file paths never leave the parser. In control mode, the text of a request you press Review on is shown to you and not kept.
- The server listens on 127.0.0.1 by default and refuses requests whose `Host` is not localhost or a value you allowed. It sends a strict Content Security Policy and `nosniff`, and makes no requests to any outside host. Fonts, the favicon and the page with its inline marks are compiled into the binary.
- The state folder (by default `.state/`) holds `transcripts.json` and `codex.json` (offsets and numbers), `t3.json` (which thread launched which) and `history.json` (daily totals older than the week). The launcher saves its log there as `wamt.log`. Control mode adds `control.json` and `control-log.jsonl`, with an older log kept as `control-log.old.jsonl`. The status line writes `cc-limits.json` (Claude's percentages and reset times), and its installer keeps `settings.json.bak` and `statusline-orig.json` in the same folder. Deleting `.state/` is always safe.

## How the numbers are made

- Spend counts tokens from transcripts once per API response. Claude Code writes one response over several lines. The independent counter in `tools/crosscheck.py` checks those totals. Now and Agents use the provider turns recorded by T3, which cover providers such as OpenCode and Antigravity. Now groups today's records by the thread's provider. Agents shows recorded lifetime tokens for the agent and its helpers.
- Threads, runs, subagents, PRs and the live step come from T3's database. T3 sessions are joined to transcripts by session id. When T3 does not record which thread launched another, the launch is found inside the `t3_thread_launch` or `create_threads` call that created it.
- The 5-hour estimate opens a window at the first request after the previous one closed (rounded down to 10 minutes) and lasts five hours; T3-recorded resets override the guess. The meter compares weighted usage against the usage at the last limit hit. Chat on claude.ai and other devices count toward the real limit but cannot be seen here.
- The forecast projects weighted usage over the last 30 minutes (idle minutes included, never less than 5) to the cap.
- Claude's own `rate_limits` replace the estimate when the status line is installed. The wrapper writes only those two percentages and reset times; the page ages the report to decide whether it is still fresh.
- Codex counts in totals as its own app and model family, but not in the Claude plate. Its limit line is Codex's own number.
- Days are local calendar days. Seven are kept live (the last three in detail, days 4 to 7 as daily totals). Older days move to `.state/history.json`, which keeps up to 31 days, and are read once on a low-priority background thread from files last written inside that range.
- Dollars are API list-price equivalents, an estimate. Plans are not billed this way.

## Status line integration

`scripts/wamt statusline on` backs up `~/.claude/settings.json` to `.state/settings.json.bak`, saves the original `statusLine` object in `.state/statusline-orig.json`, and points `statusLine.command` at `scripts/statusline.sh`. The wrapper feeds your original command the same stdin, appends the plate and week from Claude Code's own numbers, and stores only `.rate_limits` in `.state/cc-limits.json`. It adds "needs you" when a T3 thread is waiting and the dashboard is running. Errors in the wrapper are swallowed so the status line never breaks. `statusline off` restores the saved object exactly. Only the command is ever printed, never settings values.

## Demo mode

Open <http://127.0.0.1:7317/?demo>. The views use four bundled synthetic JSON files under `/assets/demo/`. The fictional workspace includes `acme-api`, `acme-web`, `docs-site` and `infra`, with working agents, approvals, failures and a two-agent family. Spend has a 62% plate with a forecast, a weekly meter, 7 and 30-day history, PRs with checks and review states, diet tips, spoiled leftovers and a busy timeline.

Regenerate the fixtures after changing the page:

```sh
python3 tools/make-demo.py
```

The script is seeded, so output is identical on every run. Add `&theme=dark` for the dark theme and `&thread=thread:acme-api:refactor-auth-middleware` to open the drill-down.

Use `/?demo#/agents` to try the family picker, or `/?demo#/spend` to explore the usage plates.

## FAQ

**Does this send anything anywhere?** No. Nothing leaves your machine, and the server binds to loopback by default. With control mode on, WAMT also talks to T3 Code on the same machine.

**Can I act on agents from here?** Yes, if you turn it on. Run `wamt control on`, pair with T3 once, and the dashboard can stop an agent, answer an approval and start a task. Each action asks first. See [Control mode](docs/control-mode.md).

**Can it change my agent settings?** No. It never writes to `~/.t3`, `~/.claude` or `~/.codex`. The status line installer is the one exception and it only edits `statusLine.command`, with a backup and an exact restore.

**Why is my plate different from Claude's /usage?** The local estimate cannot see claude.ai chat, other devices or other apps. Install the status line integration to use Claude's own numbers.

**Why is T3 data paused but tokens still counting?** A T3 update renamed something this reads. Token figures keep working; the queries in `src/t3.rs` need updating. `scripts/wamt logs` shows details.

**How big is it?** Around 11 to 18 MB of memory and well under 1% CPU while idle. With no page open, it skips building the page data altogether.

**Can I run it without T3 Code?** Yes. Claude Code, Codex, or both work on their own.

**Is there a menu-bar option?** `scripts/swiftbar/wamt.30s.sh` is a SwiftBar or xbar plugin. Symlink it into your plugin folder; it reads only `/api/brief`.

## Disclaimer

Not affiliated with Anthropic, OpenAI or the T3 Code project.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md). Please report bugs through [GitHub issues](https://github.com/bankerneel/wamt/issues).

## Keywords

T3 Code extension, T3 Code token observation layer, Claude Code usage dashboard, Claude Code token tracker, Claude rate limit monitor, 5-hour limit tracker, weekly limit tracker, Codex usage, LLM cost dashboard, AI agent observability, local-first, Rust.

## License

MIT. See [LICENSE](LICENSE).
