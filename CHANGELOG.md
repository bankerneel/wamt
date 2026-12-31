# Changelog

## Unreleased

- The sky is cut paper, and your agents live in it. Each agent that works, waits for you or has failed is one small paper character on the hills, at the bitten edge where the light ends. It eats while it works, puts up a flag when it needs you and falls over when it fails. Point at it for its name, press it to open it. Short moments play once when something happens: an agent starts or finishes, the forecast gets worse by more than ten minutes, the window runs out, the light returns. In between the picture rests. With reduced motion on, it changes without moving. Demo mode has a row to try the moments.

## 0.1.4 (28 Dec 2026)

- A new look of its own, Daylight. Your 5-hour window is a sky at the top of every page: the sun shows where you are and sinks as you use the window, and night starts when you would run out at this pace. Without a known limit it shows clouds and makes no guess. If no Claude window or limit is known, the sky can show Codex's own limit. The views moved from the side to a bar on the sky on wide screens, projects moved to a row on Now, and Spend shows the last seven days as small skies. The new icons, bundled type and lamps carry the look through all five views. Running now wraps long rows, and the header makes room for its buttons on narrow screens. A new browser starts with a short welcome that says what WAMT found and what it keeps.
- Control mode: act on your T3 agents from the dashboard. Off by default. Run `wamt control on`, pair with T3 once, and one browser gets three buttons: Review allows a supported approval once or denies it, Stop ends an agent's turn and keeps its conversation, and New task starts one in a T3 project, in the mode that asks first. Every action opens a dialog that says what will happen, requires a second press with a single-use ticket, checks T3 again, and records the action and its result in a local log. WAMT uses T3's own local interface and still never writes its files. `wamt control off` ends it at once. Use `/?demo&control` to try the buttons on sample data. See [Control mode](docs/control-mode.md).
- Needs you names more requests as Approval. T3 records the kind of a request, such as a command or a file change, and those used to read as Waiting.
- The page's script runs by a nonce that is new for each load, so the browser allows only the dashboard script to run.
- Spend's weekly meter shows the right reset day and time when Claude Code reports its weekly limit, and gets its split by model, its forecast and the 80% alert back. It used to read the reset as Thursday 00:00 and find no usage. An open Set from /usage form keeps what you typed while the figures change, and the demo now shows a weekly meter.
- Who ate when keeps up while it is open: the now line moves, and today's lanes are read again when agents change or run, at most once a minute, or when you come back to them. Your focus, scroll position and tooltip stay, and after midnight Today is the new day. It used to stop at the moment it first loaded.
- The Ledger, Days and Projects keep your place while agents work: they redraw only what changed, so the focused row, selected text and scroll position stay. Closing a thread's drill-down goes back to its row even if the row was redrawn meanwhile. Each live update used to rebuild the whole table.
- When T3's database cannot be read, the header shows a dash for needs you and working instead of 0, and Now, Agents, PRs, the Board and Spend Live share one message: what is wrong, which setting to check, what still works and a link to the demo. Earlier T3 figures no longer stay on screen, and the page fills in by itself when T3 comes back.
- Counts that agree and explain themselves. The header number breaks down as "3 waiting, 2 errors, 2 alerts" on hover, keyboard focus or a tap, and leads to Needs you. Spend says how many of the working agents are subagents instead of adding them on top. "Waiting for you" now always means an agent that waits, and "need you" the wider total. The open PR count on Now says when helpers linked them, and Agent details lists PRs linked by helpers, each with its helper. The summary payload gains `open_prs_own`.
- Spend speaks in dollars. The week and the month lead with their estimated cost at API list prices, and weighted units stay in the CSV and move out of the page text into tooltips. Tabs with dollar figures explain that the amounts are estimates at list prices. Money looks the same everywhere, such as $47.20 and $2,122. The Ledger shows cost and share side by side, so its API prices button is gone, and Projects gains a total row that matches the week and the month.
- Choosing a project on Now filters Needs you and Recent as well as Running now. The heading names the project, and each panel says how much it leaves out, such as "5 more in other projects", with one press to show all. Any 5-hour plate alert stays visible across projects. Feed events gain an optional `project`.
- On a phone the Board says where you are needed: each column button carries its count, the Board opens on Waiting, else Error, else Working, and then keeps the column you pick. Projects without a card in that column are left out and counted once, instead of each saying Nothing here. The buttons are taller.
- More explanations open without a mouse. One question mark button beside a heading or table says what its figures count, on hover, Tab or a tap, and so does the token total in the header. Spend adds written summaries to its charts, and chart columns with figures show them on a tap. PR filters show counts and explain when a state is unavailable. A pull request's cost on Days is headed Share of thread cost and says how it is shared out, Diet shows the reason behind each tip, and the list of who ate shows requests and subagent share in the row.

## 0.1.3 (25 Dec 2026)

- Summaries stay small for very deep families. Each waiting, working or failed agent used to carry its whole chain of parents, so 100 waiting agents near the bottom of a 10,000-deep family made a 187 MB response; it is now about 0.25 MB. A chain of up to 12 parents is sent exactly as before. A longer one keeps the main thread, the lead and the nearest parents, and the tooltip on Now counts the levels left out.
- Diet turns each tip into advice with a projected saving, such as "Cap concurrent sessions at 4, saves up to $X a week". The saving's tooltip shows how it was worked out, on hover, keyboard focus or a tap. A week is the same share of your last seven days, and never more than seven days like the one shown. Tips are ordered by saving, and every T3 thread behind a tip links to its day, even when two share a title. Opus subagents now count only what subagents themselves used on Opus, so the up to three days read before the update show no Opus subagent tip.
- Alert rules on Now: an agent waiting longer than a set time, failing twice in a row, a context or the 5-hour plate past a percent, and daily token budgets per project. Each has a switch and a number, saved in the browser. A met rule shows once under Needs you, as a line on the agent's card or a row of its own, and notifies once per event through Notify me. The defaults keep the earlier notifications for waits, 85% context and the 80% plate. The `live` payload gains `projects_today` and `failing`.
- PRs, Agent details and the Board's In review cards show each pull request's recorded checks (pass, fail or running) and review state (approved, changes asked or needs review) as small badges with plain-word tooltips. PRs gains Failing checks and Needs review filters for open pull requests. Everything comes from T3's local records.
- Now and Spend say when the Claude Code or Codex folder is missing, is not a folder or cannot be opened, instead of looking like an empty fresh install: in the banner on Now and in the line under every Spend tab. The T3 banner no longer promises token figures from a folder that cannot be read.
- Accessibility: a "Skip to main content" link, landmarks and a heading for every view, focus that moves to the page heading when the view changes, real tabs with arrow keys for the Spend sections, Running and History, the day pickers and the Board's Today and Seven days, visible focus rings in both themes (one ring on the selected Agents row), darker small grey text that reads at 4.5:1 or better, and no animation when the system asks for reduced motion. The page checks now cover contrast, names, tab order, target size and headings on every view.
- A lineage family with a parent chain a few hundred agents deep no longer overflows a connection thread's stack and stops the dashboard. Family walks and the family JSON no longer recurse, and responses for existing families are unchanged.
- Now: each Needs you card names its kind (question, approval or error) with an icon, shows a labelled Open in T3 button (disabled with its reason when no link exists) and keeps Dismiss in a keyboard menu. Recent names open the agent in Agents, phones scroll the page once and keep an icon Notify button, a refused notification permission says so, and the first paint shows placeholders instead of empty panels.
- Agents and Board: on a desktop, Agents opens on the first agent waiting for you, else a working one, else the most recent, without changing the address. Opening an agent never switches Running or History under you; a note offers the other tab instead. Empty detail sections stay hidden, and the token bar splits an agent from its helpers. The Board gains a filter on title, project or lead (press `/`), marks earlier cards in Seven days, and names a lane's most common lead once.
- Windows: wamt no longer stops T3 or a backup tool from renaming, replacing or deleting the T3 database. The worker closes its read-only connection after each poll; a file stamp read from outside SQLite replaces `PRAGMA data_version` for spotting projection-only commits, and a file renamed over the path is followed and reloaded.
- Claude transcripts written with spaces in their JSON (`"type": "assistant"`) are counted in full; the usage pre-filter used to drop every such line after the first.
- HTTP: event streams and requests are capped apart, so open tabs no longer starve `/healthz` or API calls. Refusals are always real answers (400 for a malformed request line or header, 431 for an oversized head, 503 for a full pool), never a bare reset. Duplicate `Host` headers are refused, and the 5 s head deadline now covers the whole head.
- Health reports whether the Claude Code and Codex folders can be read (`claude_root_ok`, `codex_root_ok` with a short reason), the log names an unreadable folder once, and Codex reading starts when its folder appears.
- `health.t3_error` gives a short reason without the database path (the log keeps the path). A missing `WAMT_UI` file answers 500. `WAMT_UTC_OFFSET_MIN` is held to 14 hours either way. `/api/thread` and `/api/timeline` answer 503 `busy, retry` throughout a transient database lock.
- CI and release builds try the Rust toolchain download up to five times, so a short network failure on a runner no longer fails the run. Builds and tests still run once.
- CI clicks through the five views in a real browser on demo data for every pull request, and `AGENTS.md` sets the house rules for coding agents.
- The user guide and README describe the current page, including alert rules and budgets, cost advice, pull request checks and the Board filter.
- Spend, PRs and labels: every token total names what it counts, and totals with the same scope match. Spend adds Today by app, an outside T3 count on Live, narrow-screen layouts for Live and Days, and a read-only and health line on every tab. Diet thread names open that thread's day. PRs filter by state and say what the linked agent is doing. The theme button names what it does, and an unknown address says which page is shown instead.
- Homebrew: prebuilt bottles for Apple Silicon on macOS 15, 26 and 27, so those Macs install without Rust. Each bottle is poured and run on its own macOS version before the tap changes, and the bottle block now reaches the tap: the release job used to finish without pushing it.

## 0.1.2 (16 Dec 2026)

- Windows installer: the release copy of `install.ps1` no longer stops with "No version given", so the README one-line install works again.
- Windows installer: the user PATH keeps its `%VAR%` entries and registry type when wamt is added or removed, and a reinstall with `-NoPath` still removes the PATH entry an earlier install added.
- CI proves the Windows installer installs, runs and uninstalls cleanly as a standard user, and each release starts that check against its own published files.
- Clippy runs clean in CI, with more tests for lineage, attention, PR extraction, the CPU window and the lineage cache.
- A plain-English user guide (`docs/guide.md`), and README and site screenshots of the five views from demo data.
- Release automation: the Homebrew bottle is uploaded under the file name Homebrew downloads (`wamt-<version>...`, from the bottle JSON), not the local `wamt--<version>...` name.

## 0.1.1 (10 Dec 2026)

- The sidebar wordmark sits directly on the rail, without a panel box.
- Release automation: the Homebrew bottle step finds bottles that Homebrew names with a rebuild number (`.bottle.1.tar.gz`), so the prebuilt bottle is uploaded and added to the tap.

## 0.1.0 (10 Dec 2026)

First public release.

- Now shows T3 projects, waiting agents and errors, running paths, recent activity and the local day's recorded tokens by provider.
- Agents adds a searchable, keyboard-navigable family list, Running and History views and a single details pane. Agent URLs work with browser Back and open a bottom sheet on phones.
- Spend holds the existing limits, ledger, history and project cost plates. Labels distinguish transcript usage from tokens recorded by T3.
- Group running work by project and lead, age out old errors from Needs you, and keep each viewer's dismissals and Recent filter in the browser.
- Show model, run time, milestones and linked pull requests in Agent details, and give each Spend plate group a deep link.
- Add a PRs view from T3's recorded links and a read-only Board with project lanes, seven-day Done and Error history and lazy cards.
- Use the landing wordmark in the dashboard sidebar, with a compact cookie mark at narrow widths.
- Shared lineage revisions refresh affected threads and wake browsers over SSE. The footer reports CPU as a share of the whole machine with a recent average and peak.
- Streaming changes share a refresh window, and transient lineage read errors preserve the last agent view while updates retry.
- Reconcile projection-only commits in short batches to spread out heavier lineage history reads.
- Open in T3 links to the desktop thread when the local environment ID is available.
- Windows support: the server builds and runs natively on Windows (file identity, process CPU/memory and timezone offset via hand-declared Win32 calls; USERPROFILE paths; both path separators in labels), and CI gains a windows-latest leg.
- Release automation: pushing a version tag builds Windows, macOS and Linux assets, verifies their checksums on a draft release before publishing, updates the Homebrew formula in bankerneel/homebrew-tap, and builds a prebuilt Homebrew bottle (arm64) that pours without a compiler.
- Windows installer (`scripts/install.ps1`, attached to each release): checksum-verified, no-admin install to the user folder with a user-PATH entry and a recorded uninstall.
- `wamt --version` and `wamt --help` flags.

- Live view of T3 Code threads, runs, subagents, current step, context fill and tokens, plus Claude Code and Codex sessions outside T3.
- 5-hour plate with run-out forecast and Codex limit line; weekly meter; Claude Code `rate_limits` integration and a manual calibration fallback.
- Today, yesterday and the day before; week so far; 30-day history strip; PRs with checks and review states; spoiled leftovers; cost by model, thread and project.
- Diet tips, desktop alerts, tab title and favicon status, and a small `/api/brief` summary for menu-bar plugins.
- Status line wrapper for Claude Code, login item support via launchd, and CSV and clipboard exports.
- Demo mode with synthetic fixtures for screenshots and installations without T3 Code.
- Local-first design: read-only sources, metadata only, loopback-only HTTP, strict CSP and no outside requests.
