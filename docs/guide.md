# WAMT user guide

WAMT stands for Who Ate My Tokens. It is a small dashboard that runs on your own computer. It shows what your AI agents are doing right now. It also shows what they have used and what that use would cost at API list prices.

An API is a way for programs to talk to a model service. A token is a small piece of text that a model reads or writes.

This guide uses plain words first. Short developer notes appear in boxes marked For developers.

## What WAMT is and is not

WAMT is:

- Local. It runs on your computer at `http://127.0.0.1:7317`.
- Read only. It looks at files that T3 Code, Claude Code and Codex already wrote. It does not change those files. If you want to act on your agents from here too, see [Control mode](control-mode.md). It is off until you turn it on.
- Private by design. It makes no requests to outside hosts.

WAMT is not:

- A billing tool. Dollar figures are estimates at API list prices. They are not your real bill.
- A cloud service. Nothing leaves your machine.
- A replacement for T3 Code. T3 Code still runs your agents.

One main program serves five views: Now, Agents, Spend, PRs and Board.

## Install and first run

You need at least one of these installed: T3 Code, Claude Code or Codex. Any one of them is enough. The dashboard shows what it can find. It says so when a source is not available.

### macOS

Install with Homebrew. Homebrew is a common installer for Mac apps.

```sh
brew install bankerneel/tap/wamt
wamt
```

There are ready built copies for Apple Silicon Macs with macOS 15, 26 and 27. Homebrew builds from source where no compatible bottle is available. Then open http://127.0.0.1:7317 in your browser.

If you build from source instead, run these commands in the project folder:

```sh
cargo build --release
scripts/wamt start
scripts/wamt open
```

Optional Mac commands:

```sh
scripts/wamt login on        # start at login, at low priority
scripts/wamt statusline on   # show the plate in Claude Code
```

### Windows

Open PowerShell. Paste this line. It downloads the installer, which checks the ZIP checksum. A checksum is a code that helps prove the download is intact. It then puts `wamt` on your user PATH. PATH is the list Windows searches when you type a command name.

```powershell
irm https://github.com/bankerneel/wamt/releases/latest/download/install.ps1 | iex
wamt
```

No admin rights are needed. The `wamt` command goes on your user PATH only. If your current PowerShell window cannot find `wamt`, open a new PowerShell window and try again. Then open http://127.0.0.1:7317.

### Linux

Download a release binary for your system from the [latest release](https://github.com/bankerneel/wamt/releases/latest). The release covers macOS, Windows and Linux. Run the binary, then open http://127.0.0.1:7317.

Or build from source with Rust stable and run the built program:

```sh
cargo build --release
./target/release/wamt
```

### First run

1. Start WAMT with `wamt`, or with `scripts/wamt start` on a Mac source build.
2. Open http://127.0.0.1:7317.
3. Check the word at the top right of Now. Live means the page is connected and reading data. Demo data means demo mode is on. T3 unavailable means T3's records cannot be read, and Reconnecting means the page has lost touch with WAMT.
4. Pick a view in the bar at the top, or along the bottom on a phone.

The first time you open it in a browser, a short welcome says what WAMT found on this computer and what it keeps. Open http://127.0.0.1:7317/?welcome to see it again.

Stopping the program loses nothing. The next start reads only what changed since.

> **For developers.**
> Settings are environment variables. The default address is `127.0.0.1:7317`. See [Configuration](configuration.md) for the full list, including `WAMT_BIND` and `WAMT_STATE`.

## Eating, cookies and plates

You will see food words all over WAMT. They mean simple things.

- Eating means an agent is using tokens to work right now.
- A cookie means working now. The cookie takes bites and drops crumbs while the agent works.
- A plate is your use in the current five hour window. The plate percent says how much of that window you have eaten, compared with the use that last hit a limit.
- Binging means one thread ate at least 25% of the plate in the last 30 minutes. It may be stuck in a loop.

Colors are hints, not rules. The words next to each item say what is happening.

## Tour of the five views

The sky at the top of every page is your 5-hour window, from the moment it opened on the left to its reset on the right.

- The sun stands at the current time. It starts high and sinks as you use the window.
- The dotted line shows where the sun is heading at your pace of the last 30 minutes. If it reaches the horizon before the reset, night falls there: that is when you would run out.
- The large words say the same, such as 55 minutes of light left, Light until 19:20 or Dark until 19:20.
- Clouds mean WAMT does not know your limit yet. It then shows the times and makes no guess. To use the limit Claude Code reports, turn on the status line.
- When no window is open, the sky shows a new day. Your next request starts one.
- If WAMT only has Codex's own limit to go by, the sky shows that one and says so.

Each paper character on the hills is one of your agents, up to eight, with a sign for the rest. It has a cookie or a scrap of light while it works, a flag and a lamp when it waits for you, and lies on its back when it failed. Point at it for its name, or press it to open it in Agents. A short moment plays when an agent starts, finishes, fails or needs you, when the forecast gets worse by more than ten minutes, when the window runs out and when the light returns. In between the picture rests. If you prefer a still picture, turn on reduced motion on your device. To see the moments without waiting for them, open the dashboard with `/?demo` and use the row Try a moment on Now.

The five views are in the bar on the sky. On a phone they sit at the bottom.

The top bar shows three totals across all projects: how many things need you, how many are working, and tokens today. The need you count adds up the cards and the alert rows on Now. Point at it, tab to it or tap it to see its parts, such as 3 waiting, 2 errors, 2 alerts. Clicking it opens Needs you. The browser tab title shows the same count in brackets.

The token total says what it counts. T3 tokens today comes from T3's own records. Transcript tokens today comes from Claude Code and Codex transcripts, and shows when T3's records are not available. Point at it to see what is in it. The Spend page always counts transcripts, so its total differs.

If an address names a view or tab that does not exist, a one line notice says which page is shown instead.

### Now

Now answers three questions. What needs me? What is running? What just happened?

![Now view in the light theme](screenshots/now-light.webp)

Open Now at `#/now`.

Needs you holds cards for agents that are waiting for you, and for errors up to six hours old. Waiting agents come first, the longest wait at the top. An error card stays until the thread succeeds, six hours pass or you dismiss it. Dismissals are saved in this browser only. A dismissed card comes back if the agent asks for something new or fails again.

Each card shows the agent title, what kind of request it is, and how long ago it began:

| Kind | Looks like | Means |
|---|---|---|
| Question | A speech bubble | The agent asked you something |
| Approval | A tick in a circle | The agent wants your yes before it goes on |
| Waiting | A clock | The agent waits for you, and T3 recorded another reason or none |
| Error | A warning sign and a red label | The run stopped. The card gives the reason, such as Usage limit reached |

Click a card to open that agent in Agents. Open in T3 on the card jumps to the thread, to answer a request or to retry after an error. For a helper with no thread of its own, it opens the nearest parent thread. When WAMT has no T3 link for the card, as in demo mode, the button stays greyed out and pointing at it says why. The three dots button on a card opens a small menu with Show in Agents and Dismiss. At most four cards show at first. Use the more button to see the rest.

The Alert rules button at the top of Needs you opens the rules that decide what else belongs there. The first four rules have a switch and a number, and a change counts at once:

| Rule | At first |
|---|---|
| An agent waits for you longer than some minutes | On, 0, which means right away |
| An agent fails some times in a row | On, 2 |
| An agent's context reaches some percent full | On, 85 |
| The 5-hour plate reaches some percent eaten | On, 80 |
| A project eats more than its daily token budget | None set |

A rule about an agent that already has a card adds a red line to that card, such as Failed 2 times in a row. The plate, a budget, or a full context on an agent without a card gets a row of its own under the cards. At most three rows show at first. Click a row to open the page behind it, or the cross to dismiss it. A dismissed alert stays away until it happens again or you change that number.

A run that finishes ends a row of failures, and so does starting the agent again. Failures show for six hours, like other errors. A full context shows while the agent works or waits, and for an hour after.

To give a project a budget, pick it, type how many million tokens it may eat in a day, and press Add budget. Each budget shows how much the project has eaten so far today, and Remove takes it away. A budget counts every token in Claude Code and Codex transcripts, cache reads included, the same way Spend does. The day starts at your local midnight. A budget only alerts: WAMT never stops an agent.

Rules are saved in this browser only. Demo mode keeps its own set.

Running now groups live work by project and by lead. A lead is the thread that launched the work. Helpers launched by that lead sit under it.

Each row shows the title, a state such as Working, Waiting for you or Idle, and a short step such as running a command or editing files. A cookie means working now. A badge such as 2 PRs open counts the open pull requests of that lead and its helpers, and says when helpers linked them. Click a row to open the agent. Projects with nothing running sit in a folded list below.

The row at the top of Now lists your projects. Projects with work come first. Quiet projects sit in a folded group. Work with no project sits under Unfiled. To see one project, click it. On a narrow screen, use the project picker instead. Needs you, Running now and Recent then show that project only, and the heading names it. A line such as 5 more in other projects says what is left out, and one press on it shows everything again. An alert about a project goes with its project, and any 5-hour plate alert stays visible across projects. The header totals and the Today strip still cover all projects. The address keeps your choice, so you can bookmark it, and Back undoes it.

Recent is a short activity list. Milestones is the default. Milestones show big events such as a run starting or finishing, a wait, an approval ask, a subagent starting or finishing, a PR link, a new thread, a handoff or a limit event. All shows those events plus tool use lines. This choice is saved in this browser. Click an agent name in Recent to open that agent in Agents. On a phone width screen Recent shows twelve rows, and a button shows the rest.

Today sits at the bottom of Now. It totals tokens today by T3 provider, or by transcript provider when T3 data is unavailable. A provider is the service behind the agent, such as Claude, Codex, OpenCode or Antigravity.

If T3 data cannot be read, a message near the top says why, what to check and what still works. Agents, PRs, the Board and Spend Live show the same message. The header then shows a dash for needs you and working, because WAMT does not know them. Token figures still update from any transcripts WAMT can read.

A banner says when the Claude Code or Codex folder is missing or is not a folder, so a wrong path does not look like a quiet day. The line under every Spend tab says it too.

### Agents

Agents answers who is in a family, what each agent is doing, and what it used.

![Agents view in the light theme](screenshots/agents-light.webp)

A family is a main thread plus the threads and helpers launched under it, directly or through other threads. Pick a family from the Family menu. Search by title to narrow the list. Running shows live and waiting agents, with their parent threads kept in view so the chain stays readable. Those rows say Parent thread. History shows agents that are not live or waiting, newest activity first, under Today, Yesterday and Earlier.

On a computer screen, Agents opens with an agent already shown: the first one waiting for you, or else the first one working, or else the most recent one. The address and the page stay where they are until you pick another row.

Each row shows a provider tile, the title, a state, and when the agent was last active. A cookie means working right now; the line under the list says so. In History, use the plus and minus buttons to show or fold the helpers under a lead. Select a row with the mouse, or with the keyboard keys listed below.

Opening an agent keeps the tab you are on. If the agent is listed under the other tab, such as an errored agent opened from Running, a note above the list says so and offers a button to show that tab.

The details pane on the right explains the selected agent:

- Ancestry at the top. This is the chain of parents above the agent. Click a parent to open it.
- Role, provider and model. Roles are Main thread, Lead, Subagent and Reviewer.
- A plain sentence about what the agent is doing, under which lead, and in which project.
- Run start, last activity and total run time today.
- Lifetime tokens. Itself shows tokens this agent used. When the agent has helpers, With its helpers shows this agent plus its helpers together, and a bar splits the two parts with a key, each share in percent and the total.
- Today's timeline. A strip from midnight to midnight showing when the agent worked or waited today.
- Helpers. A table of direct helpers with name, status, tokens and last seen time. Use Show more helpers for longer lists. Click a helper to open it.
- Pull requests linked to this agent and to its helpers, each with the helper's name, with their recorded checks and review state.
- Recent milestones for this agent.
- Helpers, pull requests and milestones show only when there are some. One short line lists the ones that are empty.
- Open drill-down and Open in T3 buttons, when available.

The drill-down opens a sheet for one thread day. It shows runs, tool counts and subagents, and for today a token timeline in 10 minute steps. Press Escape to close it.

Agent links include the family and agent IDs. They work with the browser Back button.

On a phone width screen, details open as a sheet from the bottom. Close it to return to the list.

### Spend

Spend answers what tokens were used, how close you are to a limit, and what the use would cost at API list prices.

Spend has seven tabs. Each tab has its own link, such as `#/spend/live`. A tab is a section of the Spend page with one job.

Every token total in Spend counts the same thing: Claude Code and Codex transcripts, including cache reads and sessions outside T3. Overview, Days and the Ledger show the same total for the same day, and a short caption on each says so.

A round question mark button beside a heading or table explains its figures and columns. Hover over it, tap it, or move to it with Tab. Escape closes the explanation. The token total and the needs you count in the header open the same way. Under each chart a line says its point in words, and hovering over a column or tapping it shows that column's numbers.

#### Overview

![Spend overview in the light theme](screenshots/spend-light.webp)

Overview opens at `#/spend/overview`. The sentence at the top reads like a short report. It covers tokens today, output tokens, requests, busy hours, how today compares with your usual pace, the API list price estimate, runs and PRs from T3, and what is live right now.

Today by app splits the same total by app, so use outside T3 is easy to see. Codex shows tokens and no price, because it has no list price here.

Last six hours is a chart. Each column is five minutes, as a share of your last limit once one is recorded. Colors show model families. The line marks when the current five hour window opened.

The 5-hour plate shows a large percent. That percent is how much of the window you have eaten. The bar splits the percent by model family. A cap line marks the level at which you last hit the limit. The striped part is a forecast: where the plate lands at reset if you keep the current pace.

The forecast text says either that you empty before reset, or that you make it to reset. It also names the pace as percent per hour. The reset time, open time, request count and note-taker share sit below the bar.

A note-taker is a helper that writes memory notes after sessions. Its share shows how much of the window it used.

Above the plate, the week box shows the week so far, led by its estimated cost at API list prices. Each day is a small sky: the lower its sun, the more that day cost. Under it are the day's cost, its share of the week and a bar that splits it by model family. The weekly meter appears when Claude Code reports its own weekly percent through the status line, or when you use Set from /usage to type the percent and the reset time from Claude /usage. Download CSV saves daily totals for up to the last 30 days.

The line at the bottom of every Spend tab says WAMT is read-only and reports WAMT itself: memory use, CPU as a percent of the whole machine with a one minute average and a recent peak, and uptime. CPU means how much processor time the dashboard program uses.

Claude Code can report its own limit numbers through its status line. When those numbers are fresh, they become the hero percent. Your local estimate still shows next to them. You can also set the percent by hand with Calibrate from /usage. That setting is kept in this browser only.

Codex has its own limit line under the plate. Codex use does not count toward the Claude plate.

#### Live

Live opens at `#/spend/live`. It answers who is eating right now.

It lists T3 threads active in the last three hours. Columns are Thread, Model, Doing, Context, Today and Last active. Context means how full the thread memory window is. Today shows output tokens, with the total including cache reads under it. Last active means how long since the last activity. On narrow screens these numbers move to one line under each row.

Rows nest helpers under their parent thread. Click a row to open the drill-down for that thread.

The filter box searches by title, project, branch or model. Press `/` to jump to this filter from anywhere in Spend. Press Escape in the filter to clear it.

Work outside T3 appears in a group at the bottom, and a button at the top counts it and jumps there. It covers Claude Code and Codex sessions outside T3 from the last 30 minutes, plus the note-taker when present.

#### Days

Days opens at `#/spend/days`. It compares the last three days in detail.

At the top is a 30 day cost chart. Each thin column is one day's estimated cost, stacked by model family. A dashed line marks your average active day. Hover over a column or tap it to see that day's numbers.

Then come hourly strips for today, yesterday and the day before. A comparison table follows. It lists output tokens, all tokens, cache share, requests, active time, pace by this time of day, model mix, T3 runs, run time, threads worked in, subagents, PRs linked, spoiled leftovers and limit times.

A spoiled leftover is a request that had to rebuild over 50K tokens of expired cache. Cache is saved repeated text that a model can reuse. Rebuilding it costs extra tokens.

A who ate list follows for each day. It ranks the biggest sources for that day. The top source can carry a prime suspect label.

Pull requests linked in those three days appear in a table. It shows PR number, title, repository, linked threads, state, CI checks and review state, a share of thread cost, and link time. When a thread linked several pull requests, its estimated cost is split evenly among them. CI means automated checks on the code change.

Use Copy yesterday and Copy today to copy a short standup summary. A standup is a brief update for your team.

#### When

When opens at `#/spend/when`. It answers who ate when during one day.

Each lane is one thread or session across the local day. Helper lanes nest under their parent lane. A top strip shows how many lanes were busy at once in each 10 minute slot, with the busiest count. Today keeps up while it is open: the now line moves, and the lanes are read again at most once a minute while agents work.

Solid segments are runs. Hatched segments are waits for you. The key above the lanes explains the colors. Click a thread lane to open its runs for that day. Day buttons switch between today, yesterday and the day before. Per session detail is kept for the last three days only.

#### Diet

Diet opens at `#/spend/diet`. It gives advice on trimming waste, one day at a time. Day buttons cover today, yesterday and the day before.

Each tip says what to do, such as "Cap concurrent sessions at 4", with the saving beside it. Under that is what was seen, then the threads behind it. Click a T3 thread name to open that thread's day. The biggest saving comes first.

Point at a saving, tap it or move to it with Tab to see how it was worked out. In short:

| Advice | The saving is |
| --- | --- |
| Start a fresh thread | cache reads above 200K tokens per request, for threads that average over 300K |
| Cap concurrent sessions at 4 | in each 10 minutes of today with more than 4 sessions, what all but the 4 biggest used |
| Split a long session | the same as a fresh thread, for sessions not already listed under it |
| Run subagents on Sonnet | the cost of subagent tokens on Opus, less the same tokens on Sonnet |
| Resume within 5 minutes (or an hour) | the cost of rebuilding expired cache, less the cost of reading it while warm |
| Turn the note-taker off | everything the note-taker used |

A week is the same share of your last seven days. It is never more than seven days like the one shown, so a quiet morning cannot promise a big number. Savings overlap, so do not add them up. The concurrency saving says "up to", because running the same work later costs the same: you save only what you skip or fold into an open session. Dollars are API list prices, not your plan's bill. Codex has no price here, so its sessions add nothing to a saving.

Plain meanings:

- Heavy context means a thread is carrying a lot of text into each request.
- Too many at once means many sessions ran at the same time.
- Marathon sessions means a session had requests across eight or more hours.
- Opus subagents means helpers used the Opus model.
- Spoiled leftovers means expired saved text that had to be rebuilt.
- Note-taker means a helper that writes memory notes after your sessions.

A tip with no saving beside it has none to project. No message content is read to make these tips.

#### Projects

Projects opens at `#/spend/projects`. It answers who ate it, by project, over 30 days.

Projects outside T3 are grouped by working folder name. T3 projects use the T3 project title.

Columns are project, dollars for 30 days, share of the listed projects, dollars for 7 days, requests, output tokens, PRs linked, merged PRs, rough dollars per merged PR, and a 30 day trend sparkline. The last row adds the projects up. A sparkline is a tiny line chart.

Rough dollars per merged PR divides the 30 day estimate by merged PR count. It is a rough guide, not a real price per PR.

#### Ledger

Ledger opens at `#/spend/ledger`. It is the bill view for one day at a time. Day buttons cover today, yesterday and the day before.

The first table totals by model. The second table itemises by thread and session. Click a T3 thread there to open that thread's day. Columns are requests, input tokens, cache read tokens, cache write tokens, output tokens and cache hits. The last two columns are the estimated cost at Claude API list prices and its share of the day.

Codex rows show tokens only. They get no share and no dollar figure, because no GPT price is assumed here.

### PRs

PRs answers which pull requests were recorded, by project and state.

![Pull requests view in the light theme](screenshots/prs-light.webp)

A pull request, or PR, is a proposed code change that teammates can review and merge.

Projects with open PRs come first. Inside a project, rows sort by state, then by newest link time. States include Open, Merged, Closed and Draft. State unavailable means no state was recorded. The buttons at the top show one state at a time, each with its count.

Under the title, small badges show what T3 last recorded:

- Checks are the automated tests that run on a pull request: checks pass, checks fail, checks running or no checks.
- Review says where people stand: approved, changes asked, needs review or commented.

Point at a badge to read what it means. Failing checks and Needs review at the top list only open pull requests with that badge. WAMT never asks GitHub, so a badge can be older than the page it describes. A state that T3 did not record is left out.

Each row shows the PR number, title, repository name, state, link time, a link to the first thread that linked the PR, an Open in T3 link when available, and an Open PR link when T3 recorded a usable web address. When the linked agent is working, waiting for you or stopped with an error, the row says so.

PRs in this view come from T3 records. If none are recorded, the view says so.

### Board

Board answers where work sits, by project, at a glance.

![Board view in the light theme](screenshots/board-light.webp)

Columns are Working, Waiting for you, In review, Done and Error. Each project is a lane across the columns. The lane header shows counts by column. Lanes with current work start open, and quiet ones start closed. Click the header to open or close a lane. Your choice is saved in this browser.

Each card shows the agent title, lead name when useful, tokens, a PR badge when present, and last activity time. When several cards in a lane share one lead, the lane header says mostly under that lead and those cards leave it out. Error cards can show a short reason. Cards in review show the recorded checks and review state of up to three open pull requests, those with failing checks or requested changes first. Empty cells stay blank. A long column shows 20 cards, and a button shows more. Click a card to open that agent in Agents. The board updates as agents work. With control mode on, it also offers New task.

The filter box keeps cards whose title, project or lead contains what you type. Lanes without a match hide while you filter. Press `/` to jump to it, and Escape to clear it.

Use Show to pick the window:

- Today shows Done and Error items from today only.
- Seven days widens Done and Error to today plus the six previous calendar days. Cards from before today carry an Earlier this week mark.

Working, Waiting and In review show current work. The window does not hide current cards.

On a phone width screen, the board shows one column at a time. The buttons above the lanes pick the column, and each says how many cards it holds. The board opens on Waiting when an agent waits for you, else on Error, else on Working. Once you press a button, that column stays until you reload the page. Projects without a card in the column are left out, and a line under the lanes says how many. Each lane header counts its cards in the column.

## What token and dollar numbers mean

Tokens in Spend come from Claude Code and Codex session files. Each API response is counted once. A response can be written over several lines in a file. Counting it once avoids double counts.

Now and Agents use provider turn records from T3. A provider turn is one recorded step by the model service behind a T3 thread. This covers T3 providers such as OpenCode and Antigravity. Because sources differ, totals in different views can differ a little.

Token kinds are input, output, cache read, cache write and other. Input tokens are text sent to the model. Output tokens are text the model wrote back. Cache read tokens are saved text reused. Cache write tokens are saved text stored for reuse.

Weighted units let different models share one meter. Heavier models count more per token, based on list price. Dollars are weighted units divided by 1,000,000. That gives an API equivalent estimate at list prices.

Limits of these numbers:

- They are estimates. Plans are not billed this way.
- They only see this computer. Chat on claude.ai, other devices and other apps also count toward real limits. WAMT cannot see them.
- The five hour window opens at the first request after the previous window closed, rounded down to 10 minutes. It lasts five hours. A reset recorded by T3 overrides the guess.
- The forecast uses your pace over the last 30 minutes. Idle minutes count in that pace. Idle means no requests for a while.
- Codex counts in token totals as its own family. It does not count in the Claude plate. Its limit line is the number Codex reports itself.
- Days are local calendar days. The last three days are kept in detail. Days four to seven keep daily totals. Older days move to a history file that keeps up to 31 days.

> **For developers.** Spend counts transcript usage once per API response. Now and Agents use T3 provider turns. See How the numbers are made in the README for the weighting and window rules.

## Keyboard shortcuts

These shortcuts are built into the page:

- `/` in Spend jumps to the Live filter. If you are on another Spend tab, it also opens Live first. It does nothing while you type in a text box.
- Escape in the Live filter clears the filter and leaves the box.
- `/` in Board jumps to the Board filter. Escape there clears it.
- Up and Down arrows in the Agents list or search box move the selection.
- Enter in the Agents list opens the selected agent.
- Enter or Space on a focused thread row opens the drill-down sheet.
- Tab to a round question mark button, or to a thread row in Live, shows its explanation or exact figures. Escape closes it.
- Escape closes the drill-down sheet. Escape also closes agent details on a phone width screen.
- Tab from the top of the page shows a "Skip to main content" link. Enter on it moves to the page heading. Opening another view moves there too.
- Left and Right arrows on focused tabs move between them: the Spend sections, Running and History, the Board's Today and Seven days, and the day pickers on When, Diet and Ledger. Home goes to the first tab. End goes to the last tab.
- Right arrow on a lead in History shows its helpers. Left arrow folds them.
- Enter in a calibration box sets the value. Escape cancels it.
- Escape in the Alert rules panel closes it.
- Enter, Space or Down arrow on a Needs you card's three dots button opens its menu with the first item focused. Up arrow opens it on the last item. Up and Down arrows, Home and End move inside the menu. Escape closes it and returns to the button, and Tab closes it and moves on.

Tab keeps focus inside the drill-down sheet and inside the phone width agent sheet while they are open.

## Beside T3 and on a phone

Keep WAMT open in a browser window beside T3 Code. Views update by themselves while the page stays open. Use Open in T3 links to jump back to a thread. Use agent links and the browser Back button to move around inside WAMT.

The layout adapts to narrow screens. On a phone width screen, the views stack in one column. The main tabs move to a bar at the bottom. Agent details open as a bottom sheet. Board shows one column at a time.

![Now view at phone width in the light theme](screenshots/now-mobile-light.webp)

The server listens on this computer only by default. That address reaches the program on the same computer. A separate phone on the same network cannot open it by default. The phone layout still helps when the page is open on a small window or a small screen on the computer itself.

## Notifications

Click Notify me at the top to turn on desktop notifications. Your browser will ask for permission first. The button then reads Notifying. Click it again to turn notifications off. The choice is saved in this browser.

Notifications are off until you opt in. The button appears only when your browser supports notifications in a secure page context. On a phone width screen it shrinks to a bell icon. If the browser blocks notifications, a short message under the button says how to allow them.

Once on, WAMT can notify you when:

- One of your alert rules is met. The rules sit on Now, under Alert rules in Needs you. At first they cover a waiting agent, two failures in a row, a context 85% full and the plate 80% eaten.
- A waiting thread cache is about to go cold, within five minutes.
- One thread eats over 25% of the plate in 30 minutes.
- The plate is on pace to run out before reset.
- The weekly meter passes 80%, when a weekly percent is set or reported.
- Today is about twice your usual pace by this time of day.
- After 20:00, once per day, with a short today summary.

Each event notifies once. Things already true when the page loads, or made true by editing a rule, are not treated as news. A dismissed card or row does not notify. Alerts need a WAMT tab open, in front or not. The end of day summary needs token use today.

Even with notifications off, the browser tab title shows the need you count. The favicon, the small icon in the tab, draws a ring for the plate and a red dot when a thread waits.

## Demo mode

Demo mode shows safe sample data. Open http://127.0.0.1:7317/?demo. The word Demo appears near the top. The status at the top right reads Demo data.

Demo mode loads bundled sample files. It makes no calls for live thread or usage data. Screenshots and screen shares in demo mode cannot expose your real use.

Sample projects are fictional, such as acme-api, acme-web, docs-site and infra. Demo views include working agents, waits, errors, a project over its daily token budget, a two-agent family in Agents, a plate with a forecast, a weekly meter, history, PRs, diet tips and spoiled leftovers.

Useful demo links:

- `/?demo#/agents` to try the family picker.
- `/?demo#/spend` to try the Spend plates.
- Add `&theme=dark` before the hash for the dark theme, for example `/?demo&theme=dark#/now`.

## Privacy

WAMT treats agent folders as read only input. It never reads the T3 secrets folder. No source file is written to, locked or copied.

It keeps metadata only. Metadata means notes about the records, not the message text itself. Kept items are titles, models, statuses, tool names, times and token counts. Message text, tool inputs, tool outputs, commands and file paths never reach the page. Control mode has one exception: when you press Review, the text of that one request is shown to you and not kept.

The program listens on 127.0.0.1 by default. That address is loopback, meaning this computer only. Requests for any host but localhost, or one you allowed, are refused. Pages set strict security headers. Nothing is sent outside your computer. With control mode on, WAMT also talks to T3 Code on it. Fonts, the favicon, the page with its inline marks and demo files are bundled in the program.

WAMT writes small cache files and a log in its state folder. Control mode adds pairing details and an action log there. Deleting that state folder is safe. The next start rebuilds what it needs. The status line installer also writes backup files in the same folder so your original setting can be restored.

Read the full detail in [Privacy and security](privacy.md).

> **For developers.** T3 data is opened read only with short read transactions. Transcripts are read from the last byte seen. See [Configuration](configuration.md) for paths and variables.

## Troubleshooting

### T3 not found or T3 data paused

Now, Agents, PRs, the Board and Spend Live each show a message. It says when T3 data cannot be read, or when the T3 database layout changed.

Token figures still update from any transcripts WAMT can read. The page fills in by itself once T3 can be read again.

Check that T3 Code is installed, if you want those views. If T3 keeps its data in another place, set `WAMT_T3_DB` to its `statev2.sqlite` file and start WAMT again. See [Configuration](configuration.md).

If a T3 update changed the database layout, WAMT needs a code update for its T3 queries. Check the log lines. On a Mac source build, run `scripts/wamt logs`.

### Claude Code or Codex usage is not counted

The banner on Now and the line under every Spend tab name the folder WAMT cannot read, and why: it is missing, the path is not a folder, or it cannot be opened. The page never shows the path. The log does.

If you set `WAMT_CLAUDE_ROOT` or `WAMT_CODEX_ROOT`, check the path. If you did not, the folder appears after you first use that tool. WAMT looks again every minute, so the message clears without a restart.

If you do not use that tool, nothing is wrong and the rest of the page is complete.

### Page does not open, or port in use

The default address is 127.0.0.1:7317. If another copy of WAMT already uses that port, a new copy cannot take it.

On a Mac source build, run `scripts/wamt status` to see whether WAMT is already running. Stop the old copy first, then start again.

You can also use another loopback port. For developers, set `WAMT_BIND` to an address such as `127.0.0.1:7319`, start WAMT, then open that port in your browser. Keep the address on loopback.

### Empty views

Empty can be correct. Quick checks:

- Now Running now says No agents are working right now when nothing is live.
- Live in Spend shows nobody eating when no T3 threads were active in the last three hours. Work outside T3 shows only for the last 30 minutes.
- Today strip in Now says No tokens recorded today when no provider turns are recorded for today yet.
- PRs says No pull requests recorded by T3 when T3 has recorded none.
- Board Done and Error can be empty under Today. Switch Show to Seven days to widen those two columns.
- Agents Running can look empty when no agent is live or waiting. Switch to History.
- When lane detail covers the last three days only. Older days have totals, not per session lanes.

Check the status word at the top right of Now and any banner first. They say whether a source is unavailable.

### High CPU

CPU means processor use. Open Spend and read the line at the bottom. It shows WAMT CPU as a percent of the whole machine, with a one minute average and a recent peak. It also shows memory use and uptime.

Idle use should be well under 1% CPU. Memory use is small, around 11 to 18 MB in the README FAQ. With no page open, WAMT skips building page data.

If the footer shows high CPU after a restart, close extra dashboard tabs and reopen one tab. Restart WAMT and check the footer again. Check the log for repeated read errors. If the numbers stay high, report the footer numbers and log lines with a bug report.

## FAQ

**Does this send anything anywhere?**
No. Nothing leaves your computer. The server binds to loopback by default. With control mode on, WAMT also talks to T3 Code on the same computer.

**Can it change my agent settings?**
No. It never writes to your T3, Claude Code or Codex folders. With [control mode](control-mode.md) on it can stop an agent, answer an approval or start a task when you press the button, and it asks T3 to do that. The status line installer is the one exception. It edits only the status line command, with a backup and an exact restore.

**Why is my plate different from Claude /usage?**
The local estimate cannot see claude.ai chat, other devices or other apps. Install the status line integration to use the numbers Claude reports itself when they are fresh. You can also calibrate from /usage by hand.

**Why is T3 data paused but tokens still counting?**
A T3 update may have renamed something WAMT reads. Token figures keep working. The T3 queries need updating.

**Can I run it without T3 Code?**
Yes. Claude Code, Codex, or both work on their own. Views that need T3 data say so, and link to the demo.

**How big is it?**
Around 11 to 18 MB of memory, and well under 1% CPU while idle. The Spend footer shows live numbers for your machine.

**Is there a menu bar option?**
On macOS, a SwiftBar or xbar plugin script is included. It reads only the small brief summary. Menu bar extras are Mac only.

## More docs

- [Privacy and security](privacy.md)
- [Configuration](configuration.md)
- [Development](development.md)
- [Architecture](architecture.md)

