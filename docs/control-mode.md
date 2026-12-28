# Control mode

WAMT only watches, unless you turn control mode on. A browser you unlock gets three buttons:

- **Review** on a Needs you card: allow a supported approval once, or deny it.
- **Stop** in an agent's details: end its current turn. The conversation stays, and the helpers it started stop too.
- **New task** on the Board: start a task in one of your T3 projects.

Every button opens a dialog that says what will happen. Nothing reaches T3 until you press a second button there.

T3 has no pause. Stop is the closest: send the agent a message in T3 and it carries on.

## Turn it on

You need T3 Code running on the same computer. This was built and tested against T3 Code 0.1.18.

1. Run `wamt control on` in a terminal. From a source build on a Mac, run `scripts/wamt control on`.
2. In T3 Code, open **Settings**, then **Sharing & access**, and choose **Create link**. With T3's command line you can run this instead: `t3 auth pairing create --scope orchestration:read --scope orchestration:operate`
3. Paste the link or its code into the terminal. T3 lists WAMT under Sharing & access from then on.
4. Open the link WAMT prints. That browser now has the buttons. The link works once, for 10 minutes.

| Command | What it does |
|---|---|
| `wamt control on` | Pairs with T3 and lets one browser act. Running it again starts over: earlier browsers lose the buttons. |
| `wamt control link` | Prints a link for another browser |
| `wamt control status` | Says whether it is on and until when |
| `wamt control log` | Prints the last 40 lines of the log |
| `wamt control off` | Forgets the pairing and every browser, at once |

T3's permission lasts 30 days, and WAMT prints the date it ends. After that, or after you revoke WAMT in T3, the buttons say that the pairing ended. Run `wamt control on` again.

The command must use the same state folder as the running WAMT. If it does not, it says so and stops before it pairs: set `WAMT_STATE` to the folder that the first line of WAMT's log names. See [Configuration](configuration.md).

## What it can and cannot do

- WAMT asks T3 for two permissions, to read agents and to operate them, and gets no others even from a wider code. T3 itself does not divide "operate" any further, so what limits WAMT to the three buttons is WAMT.
- It allows one request at a time. "Always allow" stays in T3.
- A new task always starts in Supervised, the mode that asks before it runs commands or changes files. It uses the project's own model, or else the one of its latest thread, and starts where the project's new threads do: in the project folder, or in a worktree from what is checked out now.
- WAMT still never writes to T3's files and never reads T3's secrets.
- You can allow a request only when WAMT can show all of it. One without details, longer than 20,000 characters, or that T3 asks in a way of its own (Git push hooks, custom answers) can only be denied here, or answered in T3. Hidden and direction-changing characters show as codes such as `[U+202E]`.

## How it is protected

A page that can approve what agents do is worth attacking. These are the attacks it is built against.

| Attack | Defence |
|---|---|
| A website you visit sends requests to WAMT | An action needs WAMT's own address as `Origin`, a JSON body and the browser's key in a header. WAMT never sends a CORS permission |
| A website points its own name at your computer (DNS rebinding) | `Host` must be `127.0.0.1`, `localhost` or `[::1]` with WAMT's port. `WAMT_ALLOW_HOSTS` does not count for actions |
| Another computer | Refused unless WAMT listens on loopback only and the caller is on this computer |
| A web page turns control mode on | It cannot: that takes the terminal |
| A program or an agent on this computer calls WAMT | It has no browser key, and no address gives one out |
| An agent puts code in its title | Only the page's own script runs, by a nonce that is new for each load. Text from T3 is never treated as markup |
| A double click, or a request sent again | The first press only prepares. The second works for 60 seconds, once, from the same browser. The buttons wait 600 ms, and T3 ignores a repeated command |
| The request changed after you opened it | It is read from T3 again before the answer goes out. If anything differs, nothing is sent. T3 also refuses an answer to a request that is no longer open |
| Something else takes T3's port | WAMT checks that it is the paired T3 before it sends its token, and only ever calls this computer |
| Another site puts WAMT in a frame | Framing is refused |

What it does not protect against: a program that runs as you and reads your files. The token and the browser keys are in `control.json` in WAMT's state folder, readable by your user only, like T3's own files. (On Windows they have the permissions of the folder, so keep it inside your user folder.) An agent that may read any file and use the network without asking could use them, as it could use T3's. Turn control mode off if that worries you.

Demo mode has no buttons. `/?demo&control` shows them with made-up answers and sends nothing.

## The log

Each action adds two lines to `control-log.jsonl` in the state folder, one before it is sent and one with the result: the time, the action, the ids, the kind of request and your answer. It holds no titles, no request text and no task text. If WAMT cannot write the log, it does not act. At 1 MB the file moves to `control-log.old.jsonl` and a new one starts.

When T3 refuses an action, T3's reason goes to WAMT's normal log.

## For developers

`src/control.rs` holds the gate, the tickets, the log and the command line. `src/t3link.rs` is the only outgoing connection: T3's token exchange over HTTP, then its orchestration calls over a WebSocket (protocol 2), as T3's own apps do.

| Route | Answer |
|---|---|
| `GET /api/control` | `mode`: `off`, `locked` (this browser has no key), `ready`, or `unavailable` (WAMT is not on loopback). `folder`: a mark of the state folder for the command line, not its path |
| `POST /api/control/unlock` | Swaps the one-time code for a browser key |
| `POST /api/control/prepare` | Looks a target up. Answers with what to show and a ticket |
| `POST /api/control/confirm` | Sends what the ticket describes |
| `POST /api/control/options` | Projects a task can start in |
| `POST /api/control/forget` | Drops this browser's key |

The request text of an approval is read from T3 when you press Review, held in memory with its ticket, and sent to that browser only. The tests run against a small stand-in for T3 in `src/t3link.rs`.
