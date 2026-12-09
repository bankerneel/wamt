# Changelog

## Unreleased

- Lineage plate ("Who spawned whom"): one family tree from T3 lineage links with recorded tokens per agent (all providers, from T3 provider turns), subtree rollups, today timelines per agent, attention tickets for live/waiting/failed agents, and a by-provider panel. Served on demand at `/api/lineage`.
- The compact lineage map supports keyboard navigation and shares Active, Inactive and All filters, branch folds, and expandable leaf groups with the cards. Lineage and Crumbs filters work independently.
- Lineage includes resolved cross-project launches. Fold branches and Open all are disabled when the current view has nothing to fold or open.
- A full-width family overview shows crews, roles and recent activity. The dashboard attention bar links to any waiting, failed or working agent across families.
- Windows support: the server builds and runs natively on Windows (file identity, process CPU/memory and timezone offset via hand-declared Win32 calls; USERPROFILE paths; both path separators in labels), and CI gains a windows-latest leg.
- Release automation: pushing a version tag builds Windows, macOS and Linux assets, verifies their checksums on a draft release before publishing, updates the Homebrew formula in bankerneel/homebrew-tap, and builds a prebuilt Homebrew bottle (arm64) that pours without a compiler.
- Windows installer (`scripts/install.ps1`, attached to each release): checksum-verified, no-admin install to the user folder with a user-PATH entry and a recorded uninstall.
- `wamt --version` and `wamt --help` flags.

## 0.1.0

First public release.

- Live view of T3 Code threads, runs, subagents, current step, context fill and tokens, plus Claude Code and Codex sessions outside T3.
- 5-hour plate with run-out forecast and Codex limit line; weekly meter; Claude Code `rate_limits` integration and a manual calibration fallback.
- Today, yesterday and the day before; week so far; 30-day history strip; PRs with checks and review states; spoiled leftovers; cost by model, thread and project.
- Diet tips, desktop alerts, tab title and favicon status, and a small `/api/brief` summary for menu-bar plugins.
- Status line wrapper for Claude Code, login item support via launchd, and CSV and clipboard exports.
- Demo mode with synthetic fixtures for screenshots and installations without T3 Code.
- Local-first design: read-only sources, metadata only, loopback-only HTTP, strict CSP and no outside requests.
