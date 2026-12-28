# Privacy and security

wamt is built to observe without interfering. It treats every local agent directory as read-only input and never makes a network request outward.

This page describes WAMT as it comes. [Control mode](control-mode.md) is an opt-in that lets the dashboard act on T3 agents. What it changes is said in each section.

## What it reads

| Source | How it is read |
|---|---|
| `~/.t3/userdata/statev2.sqlite` | SQLite `mode=ro`, 512 KiB page cache, short read transactions, closed between polls |
| `~/.claude/projects/**/*.jsonl` | Read-only, only new bytes after the first pass, without filling the page cache |
| `~/.codex/sessions`, `~/.codex/archived_sessions` | Same append-only reader, recent files only, token counts and model names only |

It never reads `~/.t3/userdata/secrets` or any other private T3 folder. In the Docker test container those folders are hidden behind empty tmpfs mounts. No source is written to, locked or copied. WAMT holds no handle on the T3 database between polls, so it never stops T3 or a backup tool from renaming, replacing or deleting the file (Windows refuses those while any SQLite connection is open).

## What it keeps

Only metadata: titles, models, statuses, tool names, times and token counts. Message text, tool inputs and outputs, commands and file paths never leave the parser. The page never contains a message body.

Control mode has one exception. When you press Review on an agent's request, WAMT asks T3 for the text of that one request, such as the command it wants to run, and shows it in the dialog. It is never stored or logged. What you type into New task goes to T3 the same way.

The binary writes its caches to the state folder (by default `.state/`):

- `transcripts.json` and `codex.json`: byte offsets and per-day numbers for Claude Code and Codex.
- `t3.json`: which thread launched which, about 10 KB.
- `history.json`: daily totals older than the live week, about 5 KB.
The Claude Code status line wrapper writes `cc-limits.json` with the reported percentages and reset times. The launcher saves startup timings and read errors in `wamt.log`. Paths appear there, never in the page: the health payload gives only short reasons such as `database file not found` or `missing`.

Control mode, once turned on, adds `control.json` (WAMT's token for T3 and the keys of the browsers that may act) and `control-log.jsonl` (what was done, without titles or text). On Unix both are readable by your user only. The audit log rotates to `control-log.old.jsonl`. On Windows they inherit the state folder permissions.

`statusline on` additionally writes `settings.json.bak` and `statusline-orig.json` in the same directory so the original Claude Code `statusLine` can be restored exactly. Deleting `.state/` is always safe; the next start rebuilds what it needs.

The page keeps your choices in the browser's `localStorage`: the theme, the Notify choice, plate calibration, dismissals, alert rules and that you have seen the welcome. A budget stores the project's name with its number. None of it is sent to the server.

## Network posture

- The listener binds to 127.0.0.1 by default. `WAMT_BIND` can point elsewhere, but doing so is your choice.
- Requests whose `Host` header is not localhost (or an explicitly allowed `WAMT_ALLOW_HOSTS` value) are refused with 403. This blocks DNS-rebinding pages from reading the dashboard.
- Every response sets `Content-Security-Policy: default-src 'none'`, runs only the page's own script by a nonce that is new for each load, restricts styles to inline, restricts connections to `self`, and sets `frame-ancestors 'none'`, `nosniff` and `no-referrer`.
- WAMT makes no requests to outside hosts. The binary talks to T3 Code on this computer when pairing or using control mode. It accepts loopback addresses and nothing else. Fonts, the favicon, the page with its inline marks and the demo fixtures are served from the binary itself.

## Demo mode

Opening `/?demo` loads synthetic fixtures compiled into the binary. In that mode the page makes no calls to `/api/state`, `/events`, `/api/thread`, `/api/timeline` or `/api/brief`, so a screenshot or a screen share cannot expose real usage.
