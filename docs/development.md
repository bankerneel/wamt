# Development

## Local setup

```sh
cargo build --release
cargo test
cargo clippy --all-targets -- -D warnings
```

The Lint workflow runs the same clippy command on every pull request.

The CI and Release workflows install Rust through `.github/actions/rust-toolchain`, which tries a failed download again, up to 5 attempts in about two minutes. Each failed attempt leaves a warning on the run. Builds and tests are never retried. A macOS job that is cancelled after 15 to 30 minutes with no steps is something else: GitHub had no free Mac. Use Re-run failed jobs on that run.

Never run the server against real data on the host during development. Use the Docker scripts below. On macOS, `orb start` starts the Docker engine if it is not already running; wait until `docker info` succeeds.

## Docker test scripts

All scripts live in `scripts/` and assume the project root as the working directory.

### `scripts/dtest.sh`

Runs a command in a Rust container with the project mounted read-write at `/src` and cargo caches in named volumes. With no arguments it runs `cargo test`.

```sh
scripts/dtest.sh
scripts/dtest.sh sh -c 'cargo test && cargo build --release'
```

`SB_TARGET` selects the cargo target volume (default `sb-target`), so parallel checkouts can build side by side.

### `scripts/drun.sh`

Builds nothing; it runs `target/release/wamt` from the shared `sb-target` volume inside a container against real data mounted read-only. Private T3 folders are hidden behind empty tmpfs mounts, and only `~/.codex/sessions` and `~/.codex/archived_sessions` are mounted. The page is served from `ui/index.html` on port 7318.

```sh
scripts/drun.sh          # container name sb-test, host port 7318
```

It accepts `SB_NAME`, `SB_PORT` and `SB_TARGET`:

```sh
SB_NAME=wamt-a SB_PORT=7319 SB_TARGET=sb-target-a scripts/drun.sh
```

Run `cargo build --release` through `scripts/dtest.sh` first, since the container uses the shared target volume.

### `scripts/dshot.sh`

Screenshots the running container's page with headless Chromium into `shots/`.

```sh
EXTRA='&demo' scripts/dshot.sh overview dark 1600 2600
EXTRA='&demo' scripts/dshot.sh overview-demo light 1400 1200
THREAD=thread:acme-api:refactor-auth-middleware EXTRA='&demo' scripts/dshot.sh drill light 1400 2200
```

Arguments are `<name> <light|dark> <width> <height>`. `SB_NAME` and `SB_PORT` select the target container. `EXTRA` appends extra query parameters and `THREAD` opens the drill-down panel.

Crop screenshots with `sips`:

```sh
sips -c <height> <width> --cropOffset <y> <x> shots/name.png --out docs/screenshots/name.png
```

Note that `sips` treats a `0 0` crop offset as unset and centers the crop; use a one-pixel offset to crop from the top. Keep images under about 400 KB.

## UI work

`WAMT_UI` serves the page from disk, so HTML edits show up on reload without a rebuild:

```sh
WAMT_UI=/absolute/path/to/ui/index.html target/release/wamt
```

In the container, `drun.sh` sets `WAMT_UI=/ui/index.html` and mounts `ui/` read-only. Under `Ui::Disk`, assets are read from `ui/assets/` on every request.

## Control room checks

`tools/check-control-room.mjs` clicks through the five views in a headless Edge, Chrome or Chromium over the Chrome DevTools Protocol, using real mouse and keyboard input. It needs Node 22 or later and a WAMT that is already running; it never starts or stops the server. Each check waits for a named condition and fails after a fixed timeout, without retrying.

The accessibility checks visit every view in light and dark at 1440 and 390 px wide. They read names from the browser's accessibility tree, measure text contrast, target size and scroll boxes that keys cannot reach, and check headings, tabs and ID references. They also walk each view with Tab, print the focus order, and fail when a stop has no visible ring. They are not a full audit: run axe-core as well before a large UI change, and keep it outside the repo.

### Alert rules

`node --test tools/check-alert-rules.mjs` lifts the rule evaluation out of `ui/index.html` and checks thresholds, event keys, re-arming and first reads with plain facts. It needs no browser or server, and runs first in the `ui-acceptance` job.

`node tools/check-site.mjs --out DIRECTORY` serves the landing page in `site/` with the headers of the live site and checks it in Chrome at five sizes: no sideways scroll, no outside requests, contrast, keyboard focus, reduced motion and the page without JavaScript. It then walks the 3D story at four more, two of them in small steps, looks for words over words and empty stretches, and checks that nothing is drawn at rest. It saves a picture of each size and sheets of all scenes.

`node --test tools/check-sky.mjs` does the same for the sky: what it may claim in each state, where night starts, and that words on it always get a color that reads. It runs in the same job.

`node --test tools/check-control-mode.mjs` does the same for control mode: what each dialog shows, which buttons it offers, the wording of every error and the order of steps. It runs in the same job.

### Demo data

`--demo` runs only the checks that hold for the demo fixtures. Pages load with `?demo`, and the harness answers any `/api/` request from the same fixtures, so the run never depends on what the server has read. Checks that need real T3 or transcript history are listed as `SKIP`. This is what CI runs. Point every source at an empty folder and use an isolated port:

```sh
cargo build --release
root="$(mktemp -d)"
mkdir -p "$root/state" "$root/t3" "$root/claude/projects" "$root/codex/sessions"
WAMT_BIND=127.0.0.1:17421 WAMT_STATE="$root/state" WAMT_T3_DB="$root/t3/statev2.sqlite" \
  WAMT_CLAUDE_ROOT="$root/claude/projects" WAMT_CODEX_ROOT="$root/codex/sessions" \
  target/release/wamt &
node tools/check-control-room.mjs --demo --url http://127.0.0.1:17421 \
  --viewport 1440x900 --viewport 390x844
kill %1
```

### Real data

Without `--demo` the harness also checks the dashboard against the data the server reads, and saves screenshots of it. Run it against a WAMT on port 17317 or on an isolated port from 17400 up; it refuses other ports, so it cannot drive the everyday dashboard on 7317. Following the rule above, serve real data from the container:

```sh
SB_PORT=17317 scripts/drun.sh
node tools/check-control-room.mjs
```

These screenshots show real projects and thread titles. Keep them out of commits and issues.

### Options and output

| Option | Default | What it does |
|---|---|---|
| `--demo` | off | Run only the checks that hold for the demo fixtures. |
| `--docs` | off | Run no checks. Save the 12 demo pictures that the README, guide and site use, at 1440x900 and 420x844 with twice the pixels, light and dark, as WebP under 400 KB. |
| `--walk` | off | Run no checks. Open every view at 1440x900, 420x844 and 390x844, light and dark, print what each one says with its cut-off text, small text, small controls, scroll length and mouse-only hints, and save a picture of each. Use it to review the page as a reader. |
| `--url URL` | `WAMT_CHECK_URL`, else `http://127.0.0.1:17317` | The running WAMT. `--port PORT` is short for a loopback URL. |
| `--browser PATH` | `WAMT_BROWSER`, else detected | Edge or Chrome on Windows; `google-chrome`, `chromium` or `chromium-browser` on the `PATH` elsewhere. |
| `--viewport WxH` | 1440x900, 1280x800 and 390x844 | Repeat for each size. Limits the layout measurements and screenshots; interaction checks keep the size they were written for. |
| `--budget SECONDS` | `WAMT_CHECK_BUDGET_S`, else 300 with `--demo` and 900 without | Stops the run when time is up and fails it. |
| `--out DIRECTORY` | a new temporary folder | Where `report.json` and the PNG screenshots go. |

The run ends with a table of every check and its time. `report.json` also records each click and the layout measurements, and a failed check saves `failed-<n>-<check>.png`. The exit code is nonzero if any check fails, if none passes, or if the budget runs out. Under GitHub Actions each failure is also an error annotation on the pull request.

The `ui-acceptance` job in `.github/workflows/ci.yml` builds the release binary, starts it on 127.0.0.1:17421 with empty temporary data folders, waits for `/healthz`, runs `--demo` at 1440x900 and 390x844, and always stops the server. It keeps the report and the demo screenshots as the `ui-acceptance-report` artifact for 14 days, whether it passes or fails. The job also runs `--walk`: its text is in the job log and its pictures are in the artifact's `walk` folder. The `pictures` folder holds the `--docs` pictures.

To update the pictures in the docs and on the site, add the line `Save-pictures: yes` to the message of the newest commit on a pull request. When the acceptance checks pass, the `save-pictures` job commits the 12 pictures to `docs/screenshots/` and `site/img/screenshots/` on that branch. With the line `Save-pictures: review` it commits contact sheets instead, as `docs/screenshots/review-*`, even when a check failed. Look at them, then delete them before merging. With the line `Check-safari: yes` a Mac opens both pages in Safari, on the Mac itself and on an iPhone simulator, and its sheets come with the review ones. It is the only CI job that can write to the repository: it never runs for a fork or for `main`, it takes only the picture files named in it, and it runs nothing from the branch or the report. Its commit starts no new CI run. Pull it, look at each picture, and set the `width` and `height` in `site/index.html` to match. Raise the `?v=` on their addresses there too, because browsers keep `/img/` files for a year.

When you add a check, find elements by id, role, ARIA state or `data-*` attribute rather than by layout classes or position, so that visual changes do not break it.

## Releasing an update

```sh
scripts/wamt update              # test in Docker, build release, restart, health-check
scripts/wamt update --no-docker  # skip the Docker test and Linux build
```

`scripts/test-statusline.sh` exercises the status line wrapper and installer with a throwaway `HOME` and a fake dashboard. It never touches the real `~/.claude`.

## Demo fixtures

`tools/make-demo.py` generates the four fixture files used by demo mode:

```sh
python3 tools/make-demo.py
```

It writes `ui/assets/demo/state.json`, `thread.json`, `timeline.json` and `lineage.json`. The script is seeded, so output is byte-for-byte identical on every run. Keys and nesting mirror the live API payloads, but every project, thread, id and number is invented. One story drives every file: the `STORY` table gives each T3 thread its status, waits and runs, and `SESSIONS` gives what each transcript session ate and when, so a thread has one status and one waiting time on every view and totals with the same scope agree. `thread.json` maps each demo thread id to its `/api/thread` payload, because demo mode serves one file for every drill-down. The files are compiled into the binary through the `ASSETS` table in `src/main.rs`, so rebuild after changing them unless you are serving the UI from disk.

## Code layout

| Area | Files |
|---|---|
| Worker threads and configuration | `src/main.rs` |
| T3 database reader | `src/t3.rs` |
| Transcript tailing and parsing | `src/tail.rs`, `src/transcript.rs`, `src/codex.rs` |
| Aggregation and history | `src/agg.rs`, `src/backfill.rs`, `src/history.rs`, `src/projects.rs` |
| Page payloads | `src/payload.rs`, `src/feed.rs`, `src/drill.rs`, `src/timeline.rs` |
| HTTP, SSE, state cache | `src/http.rs`, `src/hub.rs`, `src/state.rs`, `src/cclimits.rs` |
| Page and assets | `ui/index.html`, `ui/assets/`, `ui/assets/demo/` |
