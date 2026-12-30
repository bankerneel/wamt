# Architecture

wamt is one Rust binary with no async runtime. It reads three local sources, keeps a small in-memory picture of recent usage, and serves one HTML page over HTTP and Server-Sent Events.

## Threads

| Thread | Job | Pace |
|---|---|---|
| `main` | Binds the listener, builds the initial snapshot, owns the HTTP server | One connection per spawned `conn` thread |
| `t3` | Reads the T3 SQLite snapshot read-only, reloads threads, runs, subagents, PRs and launch links. Opens the database for each poll and closes it before sleeping | About every 10 s, faster while busy, 60 s when idle |
| `tail` | Reads new bytes from Claude Code and Codex transcript files, updates day buckets and the plate | About once per second |
| `backfill` | On a fresh cache, reads older transcript files once, in the background | Low priority, never blocks the live threads |
| `conn` | One per HTTP connection: up to 24 requests and 16 event streams, counted apart | Requests short lived, streams as long as a tab |

All workers share an `Arc<Mutex<Shared>>`. Locks are short: workers compute outside the lock where possible, then publish. The HTTP server never reads source files on the page path except the on-demand drill-down and timeline builders.

## Data sources

- **T3 Code** (`~/.t3/userdata/statev2.sqlite`): opened with SQLite `mode=ro`, a 512 KiB page cache and short read transactions. Modules in `src/t3.rs` query the projection tables for threads, runs, turn items, run attempts and events. If a T3 update renames a column, `schema_problems()` and `json_drift()` report it in the page banner; token counting continues. The worker closes its connection after each poll and opens it again for the next, so wamt holds no handle on the database, its WAL or its shared memory between polls. On Windows an open handle would stop T3 or a backup tool from renaming, replacing or deleting the file. If another file is renamed over the path (a new file identity), or the event log goes backwards, the worker reloads everything from the new file.
- **Claude Code** (`~/.claude/projects/**/*.jsonl`): `src/tail.rs` tracks a byte offset per file and reads only appended bytes. `src/transcript.rs` parses assistant messages and usage objects. A byte search skips lines without usage before the JSON parser runs; it ignores JSON whitespace, so `"type": "assistant"` counts like `"type":"assistant"`. It uses `posix_fadvise`-style hints where available so scanning does not fill the page cache.
- **Folder health**: each full pass checks that the Claude Code and Codex folders exist and can be read. `health.claude_root_ok` and `health.codex_root_ok` report it, with a short `*_root_error` reason (`missing`, `not a folder`, `unreadable`), which the page shows in the Now banner and the line under every Spend tab, so a wrong path does not look like a fresh install. The log names the path once per change, and once for each new set of folders that cannot be listed. Codex reading starts when its folder appears.
- **Codex** (`~/.codex/sessions`, `~/.codex/archived_sessions`): the same append-only reader, limited to recent files, extracting token counts and model names only. No auth or config files are opened.
- **Claude limits** (`.state/cc-limits.json`): written by the status line wrapper, read on the tailer's tick when the file changes.

Launch relationships are not recorded by T3 directly, so `src/t3.rs` looks for the thread id inside the `t3_thread_launch` or `create_threads` tool item that created the child. The result is cached in `.state/t3.json`.

## Aggregation

`src/agg.rs` folds parsed responses into token vectors of five numbers (input, output, cache read, cache write, other) weighted by list price. Weighting lets Opus, Sonnet, Haiku and GPT usage share one meter; GPT is counted in tokens and totals but not in the Claude plate.

Records are bucketed three ways:

- 10-minute buckets for the last six hours (the spark) and the 5-hour window.
- Hourly cells for each of the last seven days.
- Daily totals for days 8 to 31, moved to `.state/history.json` as they age out.

A "cold leftover" is a request that rebuilt more than 50K tokens of cache after a gap of over five minutes (or 60 minutes for 1-hour caching). Diet tips in `src/payload.rs` are derived from the same aggregates: heavy contexts, peak concurrency, long sessions, Opus subagents, cold cache and the note-taker's share. Each carries advice, the threads behind it and, where one can be worked out, a projected weekly saving with its explanation: the day's saving as a share of the last seven days, capped at seven times the day. `compose_tips` holds the rules, its tests pin each figure on synthetic data, and `tools/make-demo.py` repeats them for the demo. No message text feeds these calculations.

## Payloads

`src/payload.rs` composes three JSON documents:

- **`live`**: clock, offset, source health, today's totals, the 5-hour window, the six-hour spark, active threads and subagents, outside sessions, note-taker state, Codex limit and Claude limits. For the alert rules it adds `projects_today` (tokens per project today, from the same transcripts and project names as Spend) and `failing` (agents whose latest runs failed two or more times in a row in the last six hours, unless a new run has started).
- **`days`**: three detailed days, a seven-day week, week info, a 30-day strip, project rollups and model prices.
- **`feed`**: the last few hundred activity events (run start and end, tool batches, waiting, PRs, subagents, handoffs).

`/api/state` returns all three together. The drill-down (`src/drill.rs`) and day timeline (`src/timeline.rs`) build smaller documents on demand using shared state and the read-only database. `src/projects.rs` attributes transcript sessions to the T3 project title or the session folder basename.

The T3 worker prepares `/api/lineage` once when viewers need a changed revision. It checks the indexed event sequence, local day and resolved launch links. A file stamp detects projection-only commits and lets the worker skip reconciliation while the source stays idle. `PRAGMA data_version` would do that only while one connection stays open, so the stamp is read from outside SQLite before each poll: the size and modification time of the database and its WAL, the database header's change counter, and the WAL-index header at the start of the `-shm` file. Every commit moves at least one of them, and wamt's own reads move none. On Linux and macOS, closing a plain handle on a SQLite file drops the locks this process holds on it, so while a drill-down or timeline request has the database open the stamp skips the file contents and simply counts as changed. On the first build of a local day it reads lifetime provider-turn usage and today's run and wait lanes. Later revisions refresh those records for affected thread IDs. The prepared graph includes lineage parents, resolved launches, native subagents, project activity and a needs-you queue across families. Walks over a family (rollups, family sizes, roots and leads, and the nested family JSON) keep their pending work on the heap, not the call stack. A chain thousands of agents deep then needs no more thread stack than a flat family, and connection threads have 256 KiB. Agent tokens come from T3 provider turns. The workspace Today strip groups the local day's recorded turns by the thread's provider.

Each lineage revision is shared by every client. The HTTP handler serializes from memory and keeps recent responses. SSE delivers a `lineage` revision after the worker publishes it. Agents fetches the current family on that signal. Now and Spend fetch the workspace summary without the family tree. Hidden pages defer rendering until they become visible. Opted-in desktop alerts still process live notifications while the page is hidden.

The worker coalesces lineage refreshes over 2.5 seconds and projection-only reconciliation over 30 seconds. Project events can reconcile immediately. A projection-only history sweep uses indexed per-thread reads in short batches and serves the last completed revision until the sweep publishes. A transient lineage read error also preserves that revision and sets `health.lineage_stale` in the live payload until recovery. A cold request waits for the first revision. An unavailable T3 database or incompatible schema clears the cache.

## Frontend

The embedded page uses hash routes for Now, Agents, Spend, PRs and Board. Now groups work by project and lead. The latest terminal run outcome is maintained independently of today's timeline. A failed thread stays marked in history after the six-hour attention cutoff, and a newer successful run clears the error. Waiting stays in attention until resolved. The browser stores ticket dismissals keyed by state and the Recent filter preference.

Alert rules are evaluated in the page, from the `live` payload alone, so they also work while the tab is hidden. They live in `localStorage` because what they build on does: the Notify choice, dismissals and the plate calibration are per browser, and a server-side rule could disagree with the plate on screen. It also keeps the server out of it: the only routes that accept a POST are control mode's. The evaluation (`matchRules` and `stepRules` in `ui/index.html`) is a pure block without DOM, storage or clock, tested by `tools/check-alert-rules.mjs`. Each match has a key that names one event (a wait and its start, a losing streak, a context until it empties, a 5-hour window, a project and day), and a key alerts once. Matches found the first time a source can be read, or right after a rule changes, are recorded without an alert.

The sky at the top of every page is drawn from the same `live` payload. What it may claim (`skyState`), its colors (`skyStrips`) and the color of the words on it (`skyTone`) are one pure block in `ui/index.html` without DOM, storage or clock, tested by `tools/check-sky.mjs`. Without a known limit it shows clouds and makes no forecast. The page checks for changes when data arrives and every 30 seconds while the tab is visible. It draws the sky in SVG first. Where WebGL is available, the layers move into place and then stop asking for frames. With reduced motion on, the SVG stays in view.

Agents indexes the chosen family once per revision and mounts the visible rows plus a buffer. Spend keeps all plates in seven linked tabs and renders the active tab. PRs and Board use views of the same cached lineage revision. They serialize only when requested, and contain PR metadata, agent states, and activity times. PR attribution uses the earliest available link. Board groups by project and defers mounting cards in folded lanes and beyond the first page of a column. Done uses the completion time and Error uses the failed run time for the selected date range.

WAMT reads the sibling `environment-id` from T3's database directory as optional public link metadata. A thread link uses the desktop app's `t3code://threads/<environment>/<thread>` format and carries no prompt. The health payload reports the process's whole-machine CPU, rolling average and peak alongside its original per-core sample.

## HTTP and SSE

`src/http.rs` is a small HTTP/1.1 server on `std::net`. GET and HEAD only, except control mode's small JSON POSTs. Routes:

| Route | Response |
|---|---|
| `/` | The page, embedded or read from `WAMT_UI` |
| `/api/state` | All three payloads as JSON |
| `/api/brief` | A tiny summary for a status line or menu-bar plugin |
| `/api/thread?id=...` | One thread's day: runs, tools, items, subagents, token timeline |
| `/api/lineage?root=...` | Selected family, recorded tokens and today segments, plus workspace projects and attention. Defaults to the family with the most live or waiting agents. |
| `/api/lineage?summary=1` | Workspace project activity, cross-family attention, today's T3 provider totals, and open pull requests per lead (`open_prs`, helpers included; `open_prs_own`, the lead's own). Each attention row's `path` lists at most 12 ancestors, root first: a longer path keeps the root, the nearest launched ancestor and the ancestors nearest the agent, and `skipped` on an entry counts the levels left out just before it. The other lineage responses carry the same rows. |
| `/api/lineage?prs=1` | Workspace summary and deduplicated pull request metadata recorded by T3, with `checks` and `review` as T3 last saved them (null when it saved none) |
| `/api/lineage?board=1` | Workspace summary and flat Board cards with agent links. A card in review lists its open pull requests in `prs`, each with its `checks` and `review` |
| `/api/timeline?day=...` | One day as horizontal lanes plus a busy-at-once strip |
| `/events` | Server-Sent Events: `hello`, `live`, `days`, `feed`, `lineage` |
| `/api/control`, `/api/control/...` | [Control mode](control-mode.md): off by default, judged by its own gate in `src/control.rs` |
| `/healthz` | `ok` |
| `/assets/...` | Fonts, favicon and demo fixtures |

Requests whose `Host` is not localhost (or an explicitly allowed extra host) get 403, and a request with two `Host` headers gets 400. The page's script runs by a nonce made for each response. Every response carries a strict CSP, `nosniff`, `no-referrer` and `frame-ancestors 'none'`. Assets are cached for a day; data is never cached.

Event streams and request/response connections are capped apart (16 streams, 24 requests), so open tabs never starve `/healthz` or an API call. A request head must arrive within 5 s in total and fit in 16 KiB. Refusals are real answers: 400 for a malformed request line or header, 431 for an oversized head, 503 for a full pool. The server reads the head before refusing, then stops writing and drains the socket before closing it, so the client gets the answer instead of a reset. When `WAMT_UI` points at a file that cannot be read, `/` answers 500 and the log names the path. `/api/thread` and `/api/timeline` answer 503 `busy, retry` while a writer holds the database lock, whether the worker or the request itself hit the lock.

## Control mode

Off by default, and then `src/control.rs` answers every action with `off` and `src/t3link.rs`, the only outgoing connection, is never used. On, an action takes two requests. `prepare` reads the target from the T3 database (ids and metadata) and, for an approval, its text from T3, and answers with what to show and a random ticket. `confirm` spends the ticket, checks the target again, writes the log and sends one command to T3 over a WebSocket opened for that call. Nothing polls and no connection stays open, so an idle WAMT costs the same with control mode on. [Control mode](control-mode.md) lists the threats and the routes.

## Memory design

The page is compiled as a `&'static str`, with fonts, images and fixtures as `&'static [u8]`. These assets live in read-only pages. The heap holds recent token aggregates, a bounded feed, file offsets and T3 metadata. The lineage cache retains the prepared graph and up to eight recent family responses. It evicts older bodies above 8 MiB in total, retaining the newest body. Cached files in `.state/` are written atomically. With no viewers, the workers still track source changes and defer lineage preparation until a page or API caller needs it.
