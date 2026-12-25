#!/usr/bin/env python3
"""Build the synthetic fixtures served in demo mode.

Run from anywhere: python3 tools/make-demo.py
Output: ui/assets/demo/{state,thread,timeline,lineage}.json

Every project, thread, id and number below is invented. The keys and nesting
mirror the live API payloads so the page can render them unchanged. A fixed
seed keeps the fixtures byte-for-byte identical on every run.

One story drives every fixture. The STORY table lists each T3 thread with its
status, waits and runs today; SESSIONS lists what each transcript session ate
and when. Totals, hours, the 5-hour plate, the live board, the lineage, the
timeline, the diet tips, PRs and the drill-downs are all derived from those two
tables, so a thread has one status, one waiting kind and one waiting-since time
on every view, and totals that claim the same scope agree.

thread.json maps each demo thread id to its /api/thread payload, because demo
mode serves one static file for every drill-down.
"""

import json
import os
import random
from datetime import datetime, timedelta, timezone

SEED = 20261118
rng = random.Random(SEED)

OFF = 0  # minutes east of UTC; the page formats everything with this
NOW = int(datetime(2026, 11, 18, 16, 20, tzinfo=timezone.utc).timestamp() * 1000)
MIN = 60_000
HOUR = 60 * MIN
DAY = 24 * HOUR
SLOT = 10 * MIN
TODAY_START = NOW - (NOW % DAY)
NOW_H = (NOW - TODAY_START) / HOUR

CODEX_MODEL = "gpt-6.1-sol"
OPUS, SONNET, HAIKU = "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"
MODELS = [OPUS, SONNET, HAIKU]
FAMILIES = ["opus", "sonnet", "haiku", "other"]
PRICES = {HAIKU: [0.1, 0.5, 0.01], OPUS: [4.0, 20.0, 0.2], SONNET: [2.0, 10.0, 0.1]}

ORCH = "thread:acme:release-train"
DEMO_THREAD = "thread:acme-api:refactor-auth-middleware"


def fam_of(model):
    model = model or ""
    if "opus" in model:
        return 0
    if "sonnet" in model:
        return 1
    if "haiku" in model:
        return 2
    if model.startswith(("gpt", "codex")) and model != "gpt-5.4":
        return 4
    return 3


def at(hours, day_i=0):
    return TODAY_START - day_i * DAY + int(round(hours * HOUR))


def day_label(days_ago):
    return (datetime(2026, 11, 18, tzinfo=timezone.utc) - timedelta(days=days_ago)).strftime("%Y-%m-%d")


def weight(model, t):
    """List-price micro-dollars: tokens times dollars per million tokens."""
    p = PRICES.get(model)
    if not p:
        return 0.0
    inp, out, read, w5, w1h = t
    return inp * p[0] + out * p[1] + read * p[2] + w5 * p[0] * 1.25 + w1h * p[0] * 2


def zero_use():
    return {"t": [0, 0, 0, 0, 0], "n": 0, "w": 0.0}


def add_use(a, b):
    return {"t": [x + y for x, y in zip(a["t"], b["t"])], "n": a["n"] + b["n"], "w": a["w"] + b["w"]}


def tidy(u):
    return {"t": list(u["t"]), "n": u["n"], "w": round(u["w"], 2)}


def tok_total(u):
    return sum(u["t"])


def big_num(n):
    v, unit = (n / 1e6, "M") if n >= 1e6 else (n / 1e3, "K") if n >= 1e3 else (n, "")
    return (str(round(v)) if v >= 10 or not unit else "%.1f" % v) + unit


def usd_s(w):
    dollars = round(w / 1e6, 2)
    return "${:,.0f}".format(dollars) if dollars >= 100 else "$%.2f" % dollars


def pct_s(share):
    return "under 1%" if 0 < share < 0.005 else "%d%%" % round(share * 100)


# ------------------------------------------------------------------ the story
# T3 threads. Segments are hours since local midnight today: run, live, wait or
# fail. A run before a wait ended with a request for you (status "waiting").
W_FLAKY = 16 + 14 / 60   # 16:14, six minutes before NOW
W_CACHE = 15.0           # 15:00
W_INFRA = 15.9           # 15:54

STORY = [
    dict(key="root", id=ORCH, thread=ORCH, title="Acme release train 2.4", project="infra",
         provider="claudeAgent", model=OPUS, parent=None, edge="root", status="live", doing="Bash",
         segs=[(8, 10.5, "run"), (12, 14, "run"), (15, NOW_H, "live")], own=48_200_000, today=21_400_000,
         created=at(10, 2), ctx=412_000),
    dict(key="auth", id=DEMO_THREAD, thread=DEMO_THREAD, title="Refactor auth middleware", project="acme-api",
         provider="claudeAgent", model=OPUS, parent="root", edge="lineage", status="live", doing="Edit",
         segs=[(8, 10, "run"), (11, 13, "run"), (14.5, NOW_H, "live")], own=31_400_000, today=17_900_000,
         created=at(10, 1), ctx=857_000),
    dict(key="repo_map", id="thread:sub:repo-map", thread="thread:sub:repo-map", title="Map the service boundaries",
         project="acme-api", provider="claudeAgent", model=HAIKU, parent="auth", edge="lineage", rel="reviewer",
         status="done", doing="done", segs=[(9, 9.4, "run")], own=2_100_000, today=2_100_000, created=at(8.95)),
    dict(key="billing", id="thread:acme-api:billing-webhooks", thread="thread:acme-api:billing-webhooks",
         title="Add billing webhooks", project="acme-api", provider="claudeAgent", model=SONNET, parent="root",
         edge="launched", status="done", doing="done", segs=[(9, 12, "run")], own=12_800_000, today=9_600_000,
         created=at(8.9)),
    dict(key="migration", id="thread:sub:migration-check", thread="thread:sub:migration-check",
         title="Check the migration plan", project="acme-api", provider="codex", model=CODEX_MODEL,
         parent="billing", edge="lineage", rel="subagent", status="live", doing="Bash",
         segs=[(13, NOW_H, "live")], own=4_900_000, today=4_900_000, created=at(12.95), ctx=212_000, ctx_max=400_000),
    dict(key="routes", id="thread:acme-web:route-check", thread=None, title="Review the rollout routes",
         project="acme-web", provider="antigravity", model="gemini-3-pro", parent="billing", edge="lineage",
         status="done", doing="done", segs=[], own=540_000, today=0, created=at(11.5, 2),
         finished=at(12.4, 2)),
    dict(key="flaky", id="thread:acme-web:flaky-e2e", thread="thread:acme-web:flaky-e2e", title="Fix flaky e2e tests",
         project="acme-web", provider="claudeAgent", model=HAIKU, parent="root", edge="lineage", status="waiting",
         doing="needs you", segs=[(10, 11, "run"), (15.6, W_FLAKY, "run", "waiting"), (W_FLAKY, NOW_H, "wait")],
         wait=("approval", at(W_FLAKY)), own=3_900_000, today=1_600_000, created=at(9, 2), ctx=96_000),
    dict(key="cacheh", id="thread:acme-web:cache-headers", thread="thread:acme-web:cache-headers",
         title="Tune cache headers", project="acme-web", provider="claudeAgent", model=OPUS, parent="root",
         edge="lineage", status="waiting", doing="needs you",
         segs=[(8.5, 10.5, "run"), (14.2, W_CACHE, "run", "waiting"), (W_CACHE, NOW_H, "wait")],
         wait=("question", at(W_CACHE)), own=6_700_000, today=3_100_000, created=at(13, 1), ctx=318_000),
    dict(key="notes", id="thread:docs-site:launch-notes", thread="thread:docs-site:launch-notes",
         title="Write launch notes", project="docs-site", provider="claudeAgent", model=SONNET, parent="root",
         edge="lineage", status="failed", doing="failed", failure="provider_error",
         segs=[(12, 12.7, "fail"), (12.8, 13.5, "fail")],
         own=2_900_000, today=2_900_000, created=at(11.9)),
    dict(key="schema", id="thread:acme-api:schema-check", thread=None, title="Check webhook signatures",
         project="acme-api", provider="codex", model=CODEX_MODEL, parent="root", edge="lineage", status="failed",
         doing="failed", failure="usage_limit", segs=[(14, 14.8, "fail")], own=2_400_000, today=0,
         created=at(13.95)),
    dict(key="links", id="thread:docs-site:link-check", thread=None, title="Check release links",
         project="docs-site", provider="opencode", model="gpt-5.4", parent="root", edge="lineage", status="done",
         doing="done", segs=[(11, 11.5, "run")], own=860_000, today=0, created=at(10.95)),
    dict(key="infra", id="thread:infra:release", thread="thread:infra:release",
         title="Approve the infrastructure release", project="infra", provider="opencode", model="gpt-5.4",
         parent=None, edge="root", status="waiting", doing="needs you",
         segs=[(W_INFRA, NOW_H, "wait")], wait=("approval", at(W_INFRA)),
         own=2_700_000, today=1_100_000, created=at(W_INFRA)),
    dict(key="rollout", id="thread:infra:rollout-check", thread="thread:infra:rollout-check",
         title="Check rollout metrics", project="infra", provider="antigravity", model="gemini-3-pro",
         parent="infra", edge="lineage", status="live", doing="Read", segs=[(16.0, NOW_H, "live")],
         own=1_400_000, today=1_400_000, created=at(15.95)),
]
NODE = {n["key"]: n for n in STORY}
for n in STORY:
    n.setdefault("rel", None)
    n.setdefault("wait", None)
    n.setdefault("failure", None)

# Pull requests, each linked by one thread. Linked times are absolute.
PRS = [
    dict(n=57, repo="acme/acme-api", title="Refactor auth middleware onto the shared session store", state="open",
         checks="pending", review="review_required", by="auth", linked=NOW - 42 * MIN),
    dict(n=42, repo="acme/acme-web", title="Set cache headers", state=None, checks=None, review=None,
         by="cacheh", linked=at(14.85)),
    dict(n=39, repo="acme/docs-site", title="Refresh launch notes", state="closed", checks="failing", review=None,
         by="notes", linked=at(13.3)),
    dict(n=61, repo="acme/acme-api", title="Add billing webhooks", state="open", checks="passing",
         review="review_required", by="billing", linked=at(11.75)),
    dict(n=60, repo="acme/acme-api", title="Split the session store out of the API", state="open", checks="failing",
         review="changes_requested", by="repo_map", linked=at(9.35)),
    dict(n=58, repo="acme/acme-api", title="Map service boundaries", state="merged", checks="passing",
         review="approved", by="repo_map", linked=at(9.5), merged_at=NOW - HOUR),
    dict(n=54, repo="acme/infra", title="Bump Postgres to 16", state="merged", checks="passing", review="approved",
         by="root", linked=at(17.0, 1)),
    dict(n=51, repo="acme/acme-web", title="Stabilise the checkout e2e suite", state="merged", checks="passing",
         review="approved", by="flaky", linked=at(12.15, 2)),
]


def prs_of(key):
    return [p for p in PRS if p["by"] == key]


# Transcript sessions per day (Claude Code and Codex only; OpenCode and
# Antigravity threads have no transcripts). Each entry: key, app, label or story
# key, model, requests, output tokens, average context per request (input plus
# cache), active intervals in hours, cold restarts (count, tokens), project.
def t3_intervals(key):
    return [(s[0], s[1]) for s in NODE[key]["segs"] if s[2] != "wait"]


NOTE_BURSTS = [(9.0, 9.1), (10.6, 10.7), (12.1, 12.2), (13.6, 13.7), (15.9, 15.97)]
SESSIONS = {
    0: [
        dict(src="root", model=OPUS, n=380, out=820_000, ctx=312_000, iv=t3_intervals("root")),
        dict(src="auth", model=OPUS, n=410, out=1_020_000, ctx=335_000, iv=t3_intervals("auth")),
        dict(src="billing", model=SONNET, n=260, out=610_000, ctx=120_000, iv=t3_intervals("billing")),
        dict(src="cacheh", model=OPUS, n=120, out=260_000, ctx=150_000, iv=t3_intervals("cacheh"), cold=(3, 420_000)),
        dict(src="migration", model=CODEX_MODEL, n=95, out=230_000, ctx=100_000, iv=t3_intervals("migration")),
        dict(src="notes", model=SONNET, n=70, out=150_000, ctx=80_000, iv=t3_intervals("notes"), cold=(2, 260_000)),
        dict(src="flaky", model=HAIKU, n=140, out=180_000, ctx=50_000, iv=t3_intervals("flaky")),
        dict(src="repo_map", model=HAIKU, n=90, out=140_000, ctx=30_000, iv=t3_intervals("repo_map")),
        dict(key="outside:cli:1", app="cli", label="acme-api CLI session", project="acme-api", model=SONNET,
             n=31, out=52_000, ctx=90_000, iv=[(13.5, 14.2), (15.75, NOW_H - 1 / 60)]),
        dict(key="outside:codex:2", app="codex", label="docs-site Codex session", project="docs-site",
             model=CODEX_MODEL, n=9, out=11_000, ctx=40_000, iv=[(15.3, 15.93)]),
        dict(key="notetaker", app="notetaker", label="claude-mem note-taker", project="No project", model=HAIKU,
             n=55, out=78_000, ctx=15_000, iv=NOTE_BURSTS),
    ],
    1: [
        dict(src="root", model=OPUS, n=360, out=760_000, ctx=305_000, iv=[(9, 12), (14, 18.2)]),
        dict(src="auth", model=OPUS, n=300, out=690_000, ctx=280_000, iv=[(10, 12.5), (15, 17.5)]),
        dict(src="cacheh", model=OPUS, n=110, out=240_000, ctx=140_000, iv=[(13, 15)], cold=(2, 300_000)),
        dict(src="flaky", model=HAIKU, n=90, out=120_000, ctx=45_000, iv=[(9.5, 10.5)]),
        dict(key="outside:cli:3", app="cli", label="acme-web CLI session", project="acme-web", model=OPUS,
             n=24, out=40_000, ctx=80_000, iv=[(16, 17)]),
        dict(key="notetaker", app="notetaker", label="claude-mem note-taker", project="No project", model=HAIKU,
             n=48, out=66_000, ctx=15_000, iv=[(10.6, 10.7), (12.6, 12.7), (15.1, 15.2), (18.3, 18.4)]),
    ],
    2: [
        dict(src="root", model=OPUS, n=300, out=640_000, ctx=290_000, iv=[(10, 13), (15, 17)]),
        dict(src="flaky", model=HAIKU, n=160, out=210_000, ctx=55_000, iv=[(9, 12.5)], cold=(1, 120_000)),
        dict(key="outside:codex:4", app="codex", label="docs-site Codex session", project="docs-site",
             model=CODEX_MODEL, n=14, out=26_000, ctx=45_000, iv=[(14, 15)]),
        dict(key="notetaker", app="notetaker", label="claude-mem note-taker", project="No project", model=HAIKU,
             n=40, out=52_000, ctx=15_000, iv=[(12.6, 12.7), (13.1, 13.2), (17.2, 17.3)]),
    ],
}
# Runs per day for days without segments in STORY: one run per interval.
OLDER_RUNS = {
    1: {"root": [(9, 12), (14, 18.2)], "auth": [(10, 12.5), (15, 17.5)], "cacheh": [(13, 15)], "flaky": [(9.5, 10.5)]},
    2: {"root": [(10, 13), (15, 17)], "flaky": [(9, 12.5)], "routes": [(11.5, 12.4)]},
}
CREATED = {0: ["repo_map", "billing", "migration", "notes", "infra", "rollout"], 1: ["auth", "cacheh"],
           2: ["root", "flaky", "routes"]}


# ------------------------------------------------------------------ sessions
def session_meta(s):
    if "src" in s:
        n = NODE[s["src"]]
        return dict(key="t:" + n["thread"], app="t3", label=n["title"], thread=n["thread"],
                    up=NODE[n["parent"]]["title"] if n["parent"] else None, project=n["project"])
    return dict(key=s["key"], app=s["app"], label=s["label"], thread=None, up=None, project=s["project"])


def spread(s, day_i):
    """One session's day split across the 10-minute slots its intervals touch."""
    cover = {}
    for a, b in s["iv"]:
        lo_ms, hi_ms = a * HOUR, b * HOUR
        k = int(lo_ms // SLOT)
        while k * SLOT < hi_ms:
            part = min(hi_ms, (k + 1) * SLOT) - max(lo_ms, k * SLOT)
            if part > 0:
                cover[k] = cover.get(k, 0) + part
            k += 1
    keys = sorted(cover)
    shares = [cover[k] * rng.uniform(0.55, 1.45) for k in keys]
    total = sum(shares)
    fr = [x / total for x in shares]
    ctx = s["n"] * s["ctx"]
    inp, w5, w1h = int(ctx * 0.02), int(ctx * 0.008), int(ctx * 0.002)
    vec = [inp, s["out"], ctx - inp - w5 - w1h, w5, w1h]

    def split(value, minimum=0):
        base = [max(minimum, int(value * f)) for f in fr]
        base[-1] += value - sum(base)
        if base[-1] < minimum:  # keep every touched slot non-empty
            need = minimum - base[-1]
            big = max(range(len(base)), key=lambda i: base[i])
            base[big] -= need
            base[-1] += need
        return base

    ns = split(s["n"], 1)
    comps = [split(v) for v in vec]
    out = []
    for i, k in enumerate(keys):
        t = [comps[c][i] for c in range(5)]
        out.append({"slot": k, "n": ns[i], "t": t, "w": weight(s["model"], t)})
    return out


def build_day(day_i):
    start = TODAY_START - day_i * DAY
    sessions = []
    for s in SESSIONS[day_i]:
        meta = session_meta(s)
        slots = spread(s, day_i)
        total = zero_use()
        for x in slots:
            total = add_use(total, x)
        cold_n, cold_tok = s.get("cold", (0, 0))
        p = PRICES.get(s["model"])
        cold_w = cold_tok * p[0] * 1.25 if p else 0.0
        sessions.append(dict(meta, model=s["model"], slots=slots, total=total,
                             cold={"n": cold_n, "tok": cold_tok, "w": round(cold_w, 2), "n_1h": 0},
                             first=start + min(x["slot"] for x in slots) * SLOT,
                             last=start + int(max(b for _, b in s["iv"]) * HOUR),
                             ctx_avg=(total["t"][0] + sum(total["t"][2:])) / total["n"]))
    return start, sessions


DAYS = {i: build_day(i) for i in range(3)}

# A thread with transcripts: T3's tokens today are its transcript tokens today,
# and its lifetime is every kept day since it was created. OpenCode and
# Antigravity threads keep the figures in STORY.
for n in STORY:
    seen = [tok_total(s["total"]) for i in range(3) for s in DAYS[i][1] if s["thread"] and s["thread"] == n["thread"]]
    if seen:
        today = [tok_total(s["total"]) for s in DAYS[0][1] if s["thread"] == n["thread"]]
        n["today"] = today[0] if today else 0
        n["own"] = sum(seen)


def day_hours(sessions, upto_slot=None):
    hours = [[0.0, 0.0, 0.0, 0.0] for _ in range(24)]
    hours_n = [0] * 24
    for s in sessions:
        f = fam_of(s["model"])
        for x in s["slots"]:
            h = x["slot"] // 6
            if f < 4:
                hours[h][f] += x["w"]
            hours_n[h] += x["n"]
    return [[round(v, 2) for v in c] for c in hours], hours_n


def active_slots(sessions):
    return sorted({x["slot"] for s in sessions for x in s["slots"]})


# ---------------------------------------------------------------- live page
def runs_today(n):
    """(start_ms, end_ms, status) for each run segment of a STORY node today."""
    out = []
    for seg in n["segs"]:
        a, b, k = seg[0], seg[1], seg[2]
        if k == "wait":
            continue
        status = seg[3] if len(seg) > 3 else {"run": "completed", "live": "running", "fail": "failed"}[k]
        out.append((at(a), min(NOW, at(b)), status))
    return out


def last_activity(n):
    """Mirrors src/lineage.rs: live and wait segments count from their start."""
    best = n["created"]
    for seg in n["segs"]:
        a, b, k = seg[0], seg[1], seg[2]
        best = max(best, at(a) if k in ("live", "wait") else min(NOW, at(b)))
    if n["status"] == "live":
        best = max(best, n["step_since"])
    if n.get("finished"):
        best = max(best, n["finished"])
    return best


for n in STORY:
    n["step_since"] = NOW - rng.randint(1, 4) * MIN if n["status"] == "live" else None
    if n["status"] == "done" and n["segs"] and not n.get("finished"):
        n["finished"] = at(n["segs"][-1][1])
    n["last_activity"] = last_activity(n)
    if n["status"] == "waiting":
        n["since"] = n["wait"][1]
    elif n["status"] == "live":
        n["since"] = at([s for s in n["segs"] if s[2] == "live"][-1][0])
    elif n["status"] == "failed":
        n["since"] = at(n["segs"][-1][1])
    else:
        n["since"] = n["last_activity"]

TODAY_SESSIONS = DAYS[0][1]
BY_THREAD = {s["thread"]: s for s in TODAY_SESSIONS if s["thread"]}


def eat_since(session, ms):
    return sum(x["w"] for x in session["slots"] if TODAY_START + x["slot"] * SLOT >= ms)


def latest_pr(key):
    ps = sorted(prs_of(key), key=lambda p: -p["linked"])
    if not ps:
        return None
    p = ps[0]
    return {"n": p["n"], "repo": p["repo"], "linked": p["linked"], "state": p["state"], "title": p["title"],
            "draft": False, "checks": p["checks"], "review": p["review"]}


def make_threads():
    rows = []
    for n in STORY:
        if not n["thread"]:
            continue
        sess = BY_THREAD.get(n["thread"])
        runs = runs_today(n)
        run = None
        if n["status"] == "live":
            live = [r for r in runs if r[2] == "running"][-1]
            run = {"run": "run:" + n["id"], "thread": n["id"], "ordinal": len(runs), "status": "running",
                   "requested": live[0] - MIN, "started": live[0], "model": n["model"], "effort": None,
                   "delegated": n["rel"] == "subagent",
                   "step": {"label": n["doing"], "kind": "tool", "since": n["step_since"]},
                   "tools": rng.randint(12, 60)}
        has_ctx = n.get("ctx")
        updated = n["since"] if n["status"] == "waiting" else n["last_activity"]
        parent = NODE[n["parent"]]["thread"] if n["parent"] else None
        rows.append({
            "id": n["id"], "title": n["title"], "project": n["project"],
            "parent": parent if n["edge"] == "lineage" else None,
            "launcher": parent if n["edge"] == "launched" else None,
            "rel": n["rel"], "model": n["model"], "effort": None, "fast": False, "source": "mcp",
            "created": n["created"], "updated": updated,
            "settled": None, "snoozed": None, "reset_at": None, "branch": None, "archived": False,
            "prs": len(prs_of(n["key"])), "pr": latest_pr(n["key"]),
            "run": run,
            "ctx": {"used": n["ctx"], "max": n.get("ctx_max", 1_000_000),
                    "cache_exp": NOW + rng.randint(12, 48) * MIN if n["status"] in ("live", "waiting") else at(13.5) + 5 * MIN,
                    "model": n["model"], "at": n["last_activity"]} if has_ctx else
                   {"used": 0, "max": 0, "cache_exp": None, "model": None, "at": 0},
            "waiting": {"thread": n["id"], "kind": n["wait"][0], "since": n["wait"][1]} if n["wait"] else None,
            "today": tidy(sess["total"]) if sess else zero_use(),
            "eat30": round(eat_since(sess, NOW - 30 * MIN), 2) if sess else 0.0,
            "last_req": sess["last"] if sess else n["last_activity"],
        })
    return rows


SUBS = [
    dict(title="Map the service boundaries", model=HAIKU, status="completed", parent="auth",
         child="thread:sub:repo-map", origin="app_owned", started=at(9), completed=at(9.4)),
    dict(title="Check the migration plan", model=CODEX_MODEL, status="running", parent="billing",
         child="thread:sub:migration-check", origin="app_owned", started=at(13), completed=None),
    dict(title="Check webhook signatures", model=CODEX_MODEL, status="failed", parent="root", child=None,
         origin="provider_native", started=at(14), completed=at(14.8)),
    dict(title="Check release links", model="gpt-5.4", status="completed", parent="root", child=None,
         origin="provider_native", started=at(11), completed=at(11.5)),
]


def make_subs():
    rows = []
    for i, s in enumerate(SUBS):
        parent = NODE[s["parent"]]["thread"]
        rows.append({"id": "sub:acme:%02d" % i, "thread": parent, "run": "run:%s:%02d" % (parent, i),
                     "child": s["child"], "origin": s["origin"], "status": s["status"], "model": s["model"],
                     "title": s["title"], "started": s["started"], "completed": s["completed"],
                     "updated": s["completed"] or NOW - 2 * MIN})
    return rows


def spark_and_window():
    """Five-minute cells for the last six hours, from today's slots."""
    first = (NOW - 6 * HOUR - TODAY_START) // SLOT
    cells_w, cells_obs = [], []
    for k in range(first, (NOW - TODAY_START) // SLOT):
        fam_w = [0.0, 0.0, 0.0, 0.0]
        obs = 0.0
        for s in TODAY_SESSIONS:
            f = fam_of(s["model"])
            for x in s["slots"]:
                if x["slot"] == k and f < 4:
                    fam_w[f] += x["w"]
                    if s["app"] == "notetaker":
                        obs += x["w"]
        r = rng.uniform(0.35, 0.65)
        for part in (r, 1 - r):
            cells_w.append([round(v * part, 2) for v in fam_w])
            cells_obs.append(round(obs * part, 2))
    return cells_w, cells_obs


def projects_today():
    """Every session's tokens today by project, so the rows add up to today's total."""
    sums = {}
    for s in TODAY_SESSIONS:
        sums[s["project"]] = sums.get(s["project"], 0) + tok_total(s["total"])
    return [{"name": name, "tokens": tokens} for name, tokens in sorted(sums.items(), key=lambda kv: (-kv[1], kv[0]))]


def failing():
    """Mirrors failing() in src/payload.rs: agents whose latest runs all failed, two or more."""
    out = []
    for n in STORY:
        runs = runs_today(n) if n["thread"] else []
        streak = []
        for run in reversed(runs):
            if run[2] != "failed":
                break
            streak.append(run)
        if len(streak) >= 2 and NOW - streak[0][1] <= 6 * HOUR:
            out.append({"thread": n["thread"], "title": n["title"], "project": n["project"], "n": len(streak),
                        "first": streak[-1][1], "last": streak[0][1]})
    return sorted(out, key=lambda f: (f["last"], f["thread"]))


def make_live():
    spark_w, spark_obs = spark_and_window()
    spark_start = NOW - 6 * HOUR
    win_start = NOW - 2 * HOUR
    first = (win_start - spark_start) // (5 * MIN)
    by_family = [round(sum(c[f] for c in spark_w[first:]), 2) for f in range(4)]
    used = round(sum(by_family), 2)
    observer = round(sum(spark_obs[first:]), 2)
    calls = sum(x["n"] for s in TODAY_SESSIONS for x in s["slots"]
                if TODAY_START + x["slot"] * SLOT >= win_start and fam_of(s["model"]) < 4)
    last30 = sum(sum(c) for c in spark_w[-6:])
    rate = round(last30 / 30, 2)
    cap_used = round(used / 0.62, 2)
    end = win_start + 5 * HOUR
    eta = NOW + int((cap_used - used) / rate * MIN) if rate > 0 else None
    if eta is not None and eta >= end:
        eta = None
    d0 = DAY_OUT[0]
    t0 = d0["total"]
    t3 = d0["t3"]
    threads = make_threads()
    return {
        "now": NOW, "off": OFF, "families": FAMILIES,
        "health": {"t3": "ok", "t3_error": None, "problems": [], "warnings": [],
                   "seq": 128_442, "last_event": NOW - MIN, "tx_ready": True,
                   "claude_root_ok": True, "claude_root_error": None,
                   "codex_root_ok": True, "codex_root_error": None,
                   "files": 42, "bytes_read": 11_800_000, "scan_ms": 46,
                   "mem": 13_900_000, "cpu": 1.1, "cpu_machine": 0.1, "cpu_minute": 0.1, "cpu_peak": 0.4,
                   "uptime": 3 * HOUR // MIN, "launch_links": 9},
        "today": {"tokens": tok_total(t0), "output": t0["t"][1], "calls": t0["n"],
                  "active_min": d0["active_min"], "runs": t3["runs"], "runs_live": t3["by_status"]["running"],
                  "threads": t3["threads_touched"], "subagents": t3["subagents"],
                  "subagents_live": sum(s["status"] == "running" for s in SUBS),
                  "prs": len({(p["repo"], p["n"]) for p in t3["prs"]}), "hits": 0,
                  "waiting": sum(n["status"] == "waiting" for n in STORY if n["thread"])},
        "window": {"active": True, "start_ms": win_start, "end_ms": end,
                   "anchored": False, "used": used, "by_family": by_family,
                   "observer": observer, "calls": calls,
                   "cap": {"used": cap_used, "hit_ms": win_start - 26 * HOUR, "start_ms": win_start - 28 * HOUR},
                   "rate_per_min": rate, "eta_ms": eta, "pct": round(used / cap_used, 4)},
        "spark": {"start": spark_start, "step": 5 * MIN, "w": spark_w, "obs": spark_obs},
        "threads": threads,
        "subs": make_subs(),
        "outside": [
            {"id": s["key"], "label": s["label"], "app": s["app"], "cwd": s["project"], "model": s["model"],
             "active": NOW - s["last"] < 2 * MIN, "last": s["last"], "today": tidy(s["total"])}
            for s in sorted(TODAY_SESSIONS, key=lambda s: -s["last"])
            if s["app"] not in ("t3", "notetaker") and NOW - s["last"] <= 30 * MIN],
        "notetaker": next({"last": s["last"], "active": NOW - s["last"] < 2 * MIN, "model": s["model"],
                           "today": tidy(s["total"])} for s in TODAY_SESSIONS if s["app"] == "notetaker"),
        "projects_today": projects_today(),
        "failing": failing(),
        "codex_limit": {"ts": NOW - 6 * HOUR, "pct": 18.0, "win_min": 10080,
                        "resets_ms": NOW + 4 * DAY, "plan": "plus"},
        # Claude Code reports its week only, so the plate keeps its own estimate.
        "cc_limits": {"seven_day": {"pct": 55.0, "resets_ms": NOW + 3 * DAY}, "at": NOW - 3 * MIN},
    }


# -------------------------------------------------------------- detailed days
TIP_TEXT = {
    "context": "<b>Start fresh when you switch tasks.</b><br>These sources averaged over 300K input and cache tokens per request. A long context is resent on every call, so a fresh thread or a compaction makes every later request cheaper.",
    "concurrency": "<b>Run fewer sessions at once.</b><br>This is the most sessions with a request in the same 10-minute slot today. Each one carries and resends its own context, and the ones left waiting for you can lose their cache.",
    "marathon": "<b>Review sessions active over many hours.</b><br>A session that keeps working across the day resends its growing context each time. Starting a fresh thread at a task change keeps contexts short.",
    "cold": "<b>Keep the prompt cache warm.</b><br>These requests rebuilt more than 50K tokens of cache after it had expired. Finishing a task before the cache goes cold, or resuming sooner, avoids paying twice.",
}
TIP_HOW = {
    "context": "The cache reads above 200K tokens per request in these threads, at each model's cache-read price. A fresh thread still has to read what it needs once, which is not taken off.",
    "concurrency": "In every 10-minute slot today with more than 4 sessions, what all but the 4 biggest ate. You save it only for work you skip or fold into an open session. The same work run later costs the same.",
    "marathon": "The cache reads above 200K tokens per request in these sessions, at each model's cache-read price. Threads already listed under Heavy context are left out.",
    "cold": "What rebuilding the expired cache cost, less what reading the same tokens from a warm cache would have cost.",
}


def long_context_cost(s):
    """Cache reads above 200K tokens per request, at the cache-read price."""
    p, t = PRICES.get(s["model"]), s["total"]["t"]
    return min(max(0, t[0] + sum(t[2:]) - 200_000 * s["total"]["n"]), t[2]) * p[2] if p else 0.0


def make_tips(day_i, sessions, day_w, week_w):
    """The same rules as compose_tips in src/payload.rs, on the story sessions."""
    share = lambda w: w / day_w if day_w else 0.0
    cost = lambda w: ", %s of the day, about %s" % (pct_s(share(w)), usd_s(w)) if w > 0 else ""
    who = lambda s, note="": {"label": s["label"], "thread": s["thread"], "note": note}
    out = []

    def add(kind, label, advice, text, threads, w, save):
        week = min(save / day_w * max(week_w, day_w), save * 7)
        tip = {"kind": kind, "label": label, "advice": advice, "text": text, "threads": threads,
               "w": round(w, 2), "share": round(share(w), 4), "usd": round(w / 1e6, 4),
               "save_usd": 0, "save": "", "how": "", "tip": TIP_TEXT[kind]}
        if week >= 10_000:
            money = usd_s(week)
            scale = ("that is %.1f%% of the day, and the same share of the %s recorded over the last 7 days is %s"
                     % (save / day_w * 100, usd_s(max(week_w, day_w)), money)) if week < save * 7 else (
                "7 days like this one come to %s. The same share of your last 7 days would be more, so the lower figure is shown" % money)
            tip["save_usd"] = round(week / 1e6, 4)
            tip["save"] = "saves %s %s a week" % ("up to" if kind == "concurrency" else "about", money)
            tip["how"] = ("<b>How this is worked out</b><br>%s<br><b>That day:</b> %s.<br><b>A week:</b> %s.<br>"
                          "An estimate at API list prices, not your plan's bill." % (TIP_HOW[kind], usd_s(save), scale))
        out.append(tip)

    weight_of = lambda s: s["total"]["w"]
    heavy = sorted([s for s in sessions if s["app"] != "notetaker" and s["ctx_avg"] > 300_000], key=lambda s: -weight_of(s))[:3]
    if heavy:
        add("context", "Heavy context", "Start a fresh thread when you switch tasks, and keep each request under 200K context tokens",
            "%s context tokens per request on average%s" % (big_num(sum(s["ctx_avg"] for s in heavy) / len(heavy)), cost(sum(map(weight_of, heavy)))),
            [who(s, ": %s per request" % big_num(s["ctx_avg"])) for s in heavy],
            sum(map(weight_of, heavy)), sum(map(long_context_cost, heavy)))
    if day_i == 0:
        slots = {}
        for s in sessions:
            if s["app"] == "notetaker":
                continue
            for x in s["slots"]:
                slots.setdefault(x["slot"], []).append((s, x["w"]))
        slot, group = max(slots.items(), key=lambda kv: (len(kv[1]), -kv[0]))
        if len(group) >= 6:
            peak = sorted((s for s, _ in group), key=lambda s: -weight_of(s))
            w = sum(map(weight_of, peak))
            save = sum(sum(sorted((w for _, w in g), reverse=True)[4:]) for g in slots.values())
            add("concurrency", "Too many at once", "Cap concurrent sessions at 4",
                "%d sessions were active at once at %02d:%02d; together they ate %s of the day, about %s" % (len(peak), slot // 6, slot % 6 * 10, pct_s(share(w)), usd_s(w)),
                [who(s) for s in peak], w, save)
    marathon = []
    for s in sessions:
        if s["app"] == "notetaker" or weight_of(s) <= 0:
            continue
        hours = len({x["slot"] // 6 for x in s["slots"]}) if day_i == 0 else (s["last"] - s["first"]) // HOUR
        if hours >= 8:
            marathon.append((s, hours))
    if marathon:
        marathon.sort(key=lambda m: -weight_of(m[0]))
        w = sum(weight_of(s) for s, _ in marathon)
        save = sum(long_context_cost(s) for s, _ in marathon if s not in heavy)
        why_none = "" if save > 0 else (". The saving is counted under Heavy context" if any(s in heavy for s, _ in marathon)
                                        else ". Cached context averaged under 200K tokens, so no saving is projected")
        one, pre = len(marathon) == 1, "in" if day_i == 0 else "spanning"
        add("marathon", "Marathon sessions", "Split %s at each task change" % ("this long session" if one else "these long sessions"),
            "%d session%s with requests %s 8 or more hours%s%s" % (len(marathon), "" if one else "s", pre, cost(w), why_none),
            [who(s, " %s %d hours" % (pre, hours)) for s, hours in marathon], w, save)
    cold = sorted([s for s in sessions if s["app"] != "notetaker" and s["cold"]["n"] and s["cold"]["w"] > 0], key=lambda s: -s["cold"]["w"])[:2]
    if cold:
        w, n, tok = (sum(s["cold"][k] for s in cold) for k in ("w", "n", "tok"))
        add("cold", "Spoiled leftovers", "Resume %s within 5 minutes to keep the cache warm" % ("this thread" if len(cold) == 1 else "these threads"),
            "%d cold restart%s rebuilt %s tokens%s" % (n, "" if n == 1 else "s", big_num(tok), cost(w)),
            [who(s, ": %d rebuild%s" % (s["cold"]["n"], "" if s["cold"]["n"] == 1 else "s")) for s in cold], w,
            sum(s["cold"]["w"] * (1 - PRICES[s["model"]][2] / (PRICES[s["model"]][0] * 1.25)) for s in cold))
    out.sort(key=lambda t: (-t["save_usd"], -t["w"]))
    return out[:5]


def t3_runs_for_day(day_i):
    """(story node, start, end, status) for every run on that day."""
    out = []
    if day_i == 0:
        for n in STORY:
            if n["thread"]:
                out.extend((n, a, b, st) for a, b, st in runs_today(n))
    else:
        for key, ivs in OLDER_RUNS[day_i].items():
            out.extend((NODE[key], at(a, day_i), at(b, day_i), "completed") for a, b in ivs)
    return out


def day_prs(day_i):
    lo = TODAY_START - day_i * DAY
    rows = []
    for p in sorted(PRS, key=lambda p: -p["linked"]):
        if lo <= p["linked"] < lo + DAY:
            n = NODE[p["by"]]
            rows.append({"n": p["n"], "repo": p["repo"], "title": p["title"], "state": p["state"], "draft": False,
                         "checks": p["checks"], "review": p["review"], "thread": n["title"],
                         "thread_id": n["thread"], "linked": p["linked"]})
    return rows


def make_day(day_i):
    start, sessions = DAYS[day_i]
    total = zero_use()
    models, apps = {}, {}
    for s in sessions:
        total = add_use(total, s["total"])
        models[s["model"]] = add_use(models.get(s["model"], zero_use()), s["total"])
        apps[s["app"]] = add_use(apps.get(s["app"], zero_use()), s["total"])
    hours, hours_n = day_hours(sessions)
    slots = active_slots(sessions)
    # Usage by the same time of day as now, for the "Usage by" row.
    cut = (NOW - TODAY_START) // SLOT
    by_now = sum(x["w"] for s in sessions for x in s["slots"] if x["slot"] < cut)
    runs = t3_runs_for_day(day_i)
    by_status = {"completed": 0, "failed": 0, "interrupted": 0, "running": 0, "waiting": 0}
    per = {}
    for n, a, b, st in runs:
        by_status[st] += 1
        e = per.setdefault(n["key"], {"id": n["thread"], "title": n["title"],
                                     "up": NODE[n["parent"]]["title"] if n["parent"] else None,
                                     "runs": 0, "failed": 0, "run_ms": 0})
        e["runs"] += 1
        e["failed"] += st == "failed"
        e["run_ms"] += b - a
    subs = SUBS if day_i == 0 else []
    sub_models = {}
    for s in subs:
        sub_models[s["model"]] = sub_models.get(s["model"], 0) + 1
    sources = []
    for s in sorted(sessions, key=lambda s: (-s["total"]["w"], -tok_total(s["total"]))):
        sources.append({"key": s["key"], "app": s["app"], "label": s["label"], "thread": s["thread"],
                        "up": s["up"], "project": s["project"], "total": tidy(s["total"]), "sub": zero_use(),
                        "cold": s["cold"], "models": {s["model"]: tidy(s["total"])},
                        "first": s["first"], "last": s["last"], "sessions": 1})
    cold = {"n": sum(s["cold"]["n"] for s in sessions), "tok": sum(s["cold"]["tok"] for s in sessions),
            "w": round(sum(s["cold"]["w"] for s in sessions), 2), "n_1h": sum(s["cold"]["n_1h"] for s in sessions)}
    return {
        "day": day_label(day_i), "start": start, "offset": OFF,
        "models": {m: tidy(u) for m, u in sorted(models.items())}, "total": tidy(total),
        "hours": hours, "hours_n": hours_n, "active_min": len(slots) * 10,
        "apps": {a: tidy(u) for a, u in sorted(apps.items())},
        "sources": sources, "sources_more": 0,
        "t3": {"runs": len(runs), "by_status": by_status,
               "run_ms": sum(b - a for _, a, b, _ in runs),
               "threads_touched": len(per),
               "threads": sorted(per.values(), key=lambda e: (-e["runs"], -e["run_ms"])),
               "subagents": len(subs), "sub_failed": sum(s["status"] == "failed" for s in subs),
               "sub_ms": sum(((s["completed"] or NOW) - s["started"]) for s in subs),
               "sub_models": sub_models, "prs": day_prs(day_i),
               "created": len(CREATED[day_i])},
        "outside_subs": {}, "hits": [], "resets": [],
        "by_now": round(by_now, 2),
        "cold": cold,
    }


DAY_OUT = {i: make_day(i) for i in range(3)}


def fam_split(hours):
    return [round(sum(c[f] for c in hours), 2) for f in range(4)]


def generic_hours(dollars):
    shape = [max(0.0, 1 - abs(h - 14) / 7) * rng.uniform(0.6, 1.4) if 8 <= h <= 20 else 0.0 for h in range(24)]
    tot = sum(shape)
    mix = [0.7, 0.25, 0.05, 0.0]
    return [[round(dollars * 1e6 * s / tot * m, 2) for m in mix] for s in shape]


def generic_day(day_i, dollars):
    hours = generic_hours(dollars)
    w = round(sum(sum(c) for c in hours), 2)
    out = int(dollars * 26_000)
    t = [int(out * 2.6), out, int(out * 95), int(out * 0.4), int(out * 0.1)]
    return {"total": {"t": t, "n": int(dollars * 9), "w": w}, "hours": hours,
            "codex_tokens": rng.randint(0, 180_000), "active_min": rng.randint(240, 420)}


def make_week():
    out = []
    for i in range(6, -1, -1):
        start = TODAY_START - i * DAY
        if i < 3:
            d = DAY_OUT[i]
            codex = sum(tok_total(s["total"]) for s in DAYS[i][1] if fam_of(s["model"]) == 4)
            entry = {"total": d["total"], "hours": d["hours"], "codex_tokens": codex, "active_min": d["active_min"]}
        else:
            entry = generic_day(i, 118.0 - i * 6 + rng.uniform(-10, 10))
        out.append({"day": day_label(i), "start": start, "total": entry["total"],
                    "fam": fam_split(entry["hours"]), "codex_tokens": entry["codex_tokens"],
                    "hours": entry["hours"], "active_min": entry["active_min"]})
    return out


WEEK = make_week()
for i in DAY_OUT:
    DAY_OUT[i]["tips"] = make_tips(i, DAYS[i][1], DAY_OUT[i]["total"]["w"], sum(d["total"]["w"] for d in WEEK))


def make_month():
    out = []
    for i in range(29, -1, -1):
        if i < 7:
            d = WEEK[6 - i]
            out.append({"day": d["day"], "t": d["total"]["t"], "n": d["total"]["n"], "w": d["total"]["w"],
                        "fam": d["fam"], "codex_tokens": d["codex_tokens"], "active_min": d["active_min"]})
            continue
        dollars = rng.uniform(40, 130) if i % 7 not in (4, 5) else rng.uniform(5, 30)
        g = generic_day(i, dollars)
        out.append({"day": day_label(i), "t": g["total"]["t"], "n": g["total"]["n"], "w": g["total"]["w"],
                    "fam": fam_split(g["hours"]), "codex_tokens": g["codex_tokens"], "active_min": g["active_min"]})
    return out


MONTH = make_month()

PROJECT_SHARE = [("acme-api", 0.34), ("infra", 0.25), ("acme-web", 0.18), ("docs-site", 0.08),
                 ("design-system", 0.06), ("data-pipeline", 0.04), ("acme-mobile", 0.03), ("No project", 0.02)]
PROJECT_PRS = {"acme-api": (18, 15), "infra": (9, 8), "acme-web": (11, 9), "docs-site": (6, 4),
               "design-system": (4, 4), "data-pipeline": (3, 2), "acme-mobile": (2, 1), "No project": (0, 0)}


def make_projects():
    acc = {name: {"w": [0.0] * 30, "n": 0, "out": 0} for name, _ in PROJECT_SHARE}
    for idx, m in enumerate(MONTH):
        back = 29 - idx
        if back < 3:
            for s in DAYS[back][1]:
                e = acc[s["project"]]
                e["w"][idx] += s["total"]["w"]
                e["n"] += s["total"]["n"]
                e["out"] += s["total"]["t"][1]
            continue
        left_w, left_n, left_o = m["w"], m["n"], m["t"][1]
        for j, (name, share) in enumerate(PROJECT_SHARE):
            last = j == len(PROJECT_SHARE) - 1
            w = left_w if last else round(m["w"] * share, 2)
            n = left_n if last else int(m["n"] * share)
            o = left_o if last else int(m["t"][1] * share)
            acc[name]["w"][idx] += w
            acc[name]["n"] += n
            acc[name]["out"] += o
            left_w, left_n, left_o = left_w - w, left_n - n, left_o - o
    out = []
    for name, e in acc.items():
        recent = [p for p in PRS if NODE[p["by"]]["project"] == name]
        base_prs, base_merged = PROJECT_PRS[name]
        days = [round(v, 2) for v in e["w"]]
        out.append({"name": name, "w30": round(sum(days), 2), "w7": round(sum(days[-7:]), 2),
                    "n30": e["n"], "out30": e["out"],
                    "prs": base_prs + len(recent), "merged": base_merged + sum(p["state"] == "merged" for p in recent),
                    "days": days})
    out.sort(key=lambda p: (-p["w30"], p["name"]))
    return out


def make_feed():
    events = []

    def ev(ts, k, node=None, **fields):
        if ts > NOW:
            return
        item = {"ts": ts, "k": k}
        if node:
            item.update({"th": node["thread"], "tt": node["title"], "project": node["project"],
                         "up": NODE[node["parent"]]["title"] if node["parent"] else None})
        item.update(fields)
        events.append(item)

    for n in STORY:
        if not n["thread"]:
            continue
        if TODAY_START <= n["created"]:
            ev(n["created"], "thread_new", n, title=n["title"])
        for i, (a, b, st) in enumerate(runs_today(n)):
            ev(a, "run_start", n, n=i + 1, model=n["model"])
            t = a + 25 * MIN
            while t < b - 5 * MIN:
                ev(t, "tools", n, tools=[["Bash", rng.randint(1, 9)], ["Read", rng.randint(1, 7)],
                                         ["Edit", rng.randint(1, 5)]], count=rng.randint(3, 18))
                t += rng.randint(25, 50) * MIN
            if st in ("completed", "failed"):
                ev(b, "run_end", n, n=i + 1, status=st, dur=b - a)
        if n["wait"]:
            ev(n["wait"][1], "waiting", n, title=n["wait"][0])
    for s in SUBS:
        parent = NODE[s["parent"]]
        ev(s["started"], "sub_start", parent, title=s["title"], model=s["model"])
        if s["completed"]:
            ev(s["completed"], "sub_end", parent, title=s["title"], status=s["status"],
               dur=s["completed"] - s["started"])
    for p in PRS:
        if p["linked"] >= TODAY_START:
            ev(p["linked"], "pr", NODE[p["by"]], n=p["n"], repo=p["repo"], title=p["title"])
    events.sort(key=lambda e: (-e["ts"], e["k"]))
    for i, e in enumerate(events):
        e["id"] = "demo:feed:%03d" % i
    return events


def make_state():
    return {"live": make_live(),
            "days": {"now": NOW, "days": [DAY_OUT[i] for i in range(3)],
                     "week": WEEK,
                     "week_info": {"total_w": round(sum(d["total"]["w"] for d in WEEK), 2),
                                   "codex_tokens": sum(d["codex_tokens"] for d in WEEK), "hits": []},
                     "month": MONTH, "projects": make_projects(),
                     "prices": PRICES},
            "feed": make_feed()}


# -------------------------------------------------------------- drill-downs
def drill_for(n):
    sess = BY_THREAD.get(n["thread"])
    runs = [{"at": a, "delegated": n["rel"] == "subagent", "model": n["model"],
             "ms": (b - a) if st != "running" else None, "n": i + 1, "status": st}
            for i, (a, b, st) in enumerate(runs_today(n))]
    buckets = []
    if sess:
        f = fam_of(sess["model"])
        for x in sess["slots"]:
            w = [0.0, 0.0, 0.0, 0.0]
            if f < 4:
                w[f] = round(x["w"], 2)
            buckets.append({"out": x["t"][1], "t": TODAY_START + x["slot"] * SLOT, "w": w})
    total_tools = sum(rng.randint(6, 30) for _ in runs) or 1
    tools = sorted([{"n": max(1, int(total_tools * s)), "name": name}
                    for name, s in (("Bash", 0.4), ("Read", 0.25), ("Edit", 0.2), ("Grep", 0.15))],
                   key=lambda t: -t["n"])
    subs = [{"title": s["title"], "model": s["model"], "at": s["started"],
             "ms": (s["completed"] - s["started"]) if s["completed"] else None, "status": s["status"],
             "origin": s["origin"]} for s in SUBS if NODE[s["parent"]] is n]
    return {
        "day": day_label(0), "day_start": TODAY_START, "id": n["thread"], "is_today": True,
        "items": [{"n": total_tools, "type": "command_execution"},
                  {"n": max(1, total_tools * 2 // 3), "type": "reasoning"},
                  {"n": max(1, total_tools // 2), "type": "assistant_message"},
                  {"n": max(1, len(runs) + 1), "type": "user_message"}],
        "model": n["model"], "now": NOW, "project": n["project"], "runs": runs,
        "subagents": subs,
        "timeline": {"bucket_ms": SLOT, "buckets": buckets, "sessions": 1 if sess else 0},
        "title": n["title"], "today": day_label(0), "tools": tools,
    }


def make_thread_fixture():
    return {n["thread"]: drill_for(n) for n in STORY if n["thread"]}


def make_timeline_fixture():
    lanes = []
    order = ["root", "auth", "repo_map", "billing", "migration", "cacheh", "flaky", "notes", "infra", "rollout"]
    for rank, key in enumerate(order):
        n = NODE[key]
        f = fam_of(n["model"])
        runs = [{"at": a, "fam": f, "model": n["model"], "n": i + 1, "status": st, "to": b}
                for i, (a, b, st) in enumerate(runs_today(n))]
        waits = [{"at": at(s[0]), "kind": n["wait"][0], "to": min(NOW, at(s[1]))}
                 for s in n["segs"] if s[2] == "wait"]
        parent = NODE[n["parent"]]["thread"] if n["parent"] else None
        lanes.append({"fam": f, "id": n["thread"], "kind": "t3", "model": n["model"], "parent": parent,
                      "runs": runs, "score": 100 - rank * 6, "title": n["title"], "waits": waits})
    for rank, s in enumerate([s for s in TODAY_SESSIONS if s["app"] in ("cli", "codex")]):
        ticks = sorted({x["slot"] for x in s["slots"]})
        f = fam_of(s["model"])
        lanes.append({"fam": f, "id": s["key"], "kind": "outside", "model": s["model"], "parent": None,
                      "ticks": ticks,
                      "runs": [{"at": TODAY_START + k * SLOT, "fam": f, "model": s["model"], "n": 1,
                                "status": "completed", "to": TODAY_START + (k + 1) * SLOT} for k in ticks],
                      "score": 30 - rank * 4, "title": s["label"], "waits": []})
    peak = [0] * 144
    for lane in lanes:
        busy = set()
        for r in lane["runs"]:
            k = (r["at"] - TODAY_START) // SLOT
            while TODAY_START + k * SLOT < r["to"] and k < 144:
                busy.add(k)
                k += 1
        for k in busy:
            peak[k] += 1
    return {"bucket_ms": SLOT, "cap": 40, "day": day_label(0),
            "day_end": TODAY_START + DAY, "day_start": TODAY_START,
            "is_today": True, "lanes": lanes, "now": NOW, "off": OFF,
            "omitted": 0, "peak": peak, "peak_max": max(peak),
            "sessions_available": True, "slots": 144, "today": day_label(0),
            "wait_available": True}


def make_lineage_fixture():
    def seg(s):
        k = s[2]
        return {"a": at(s[0]), "b": min(NOW, at(s[1])), "k": k}

    nodes = {}
    for n in STORY:
        nodes[n["key"]] = {
            "id": n["id"], "thread": n["thread"], "title": n["title"], "provider": n["provider"],
            "instance": n["provider"], "model": n["model"], "effort": None, "project": n["project"],
            "branch": None, "edge": n["edge"], "rel": n["rel"], "own": n["own"], "subtree": n["own"],
            "turns": rng.randint(20, 400), "unavailable": 0, "status": n["status"], "doing": n["doing"],
            "last_activity": n["last_activity"],
            "started": next((at(s[0]) for s in reversed(n["segs"]) if s[2] != "wait"), n.get("finished")),
            "finished": n.get("finished") if n["status"] == "done" else None,
            "prs": [], "segs": [seg(s) for s in n["segs"]], "kids": []}
        if n["failure"]:
            nodes[n["key"]]["failure"] = n["failure"]
    for n in STORY:
        if n["parent"]:
            nodes[n["parent"]]["kids"].append(nodes[n["key"]])

    for p in PRS:
        n = NODE[p["by"]]
        item = {"n": p["n"], "repo": p["repo"], "title": p["title"], "state": p["state"], "linked": p["linked"],
                "draft": False, "checks": p["checks"], "review": p["review"], "url": "https://example.invalid/%s/pull/%d" % (p["repo"], p["n"])}
        if p.get("merged_at"):
            item["merged_at"] = p["merged_at"]
        nodes[n["key"]]["prs"].append(item)

    def rollup(node):
        node["subtree"] = node["own"] + sum(rollup(k) for k in node["kids"])
        return node["subtree"]

    def collect(node, path=()):
        yield node, list(path)
        ancestor = {k: node[k] for k in ("id", "title", "status", "doing", "edge", "provider")}
        for child in node["kids"]:
            yield from collect(child, (*path, ancestor))

    root, infra = nodes["root"], nodes["infra"]
    root["kids"].sort(key=lambda k: -(k["own"] + sum(c["own"] for c in k["kids"])))
    story_of = {n["id"]: n for n in STORY}
    families, roots, attention, prs, cards = [], [], [], [], []
    projects = {name: {"last_activity": 0, "working": 0, "waiting": 0}
                for name in ("Archived lab", "No project")}
    today, open_prs, open_prs_own = {}, {}, {}
    for family in (root, infra):
        total = rollup(family)
        indexed = list(collect(family))
        flat = [agent for agent, _ in indexed]
        prov = {}
        for node, path in indexed:
            s = story_of[node["id"]]
            key = (node["provider"], node["instance"])
            tok, cnt = prov.get(key, (0, 0))
            prov[key] = (tok + node["own"], cnt + 1)
            if node["thread"] and s["today"] > 0:
                today[node["provider"]] = today.get(node["provider"], 0) + s["today"]
            project = projects.setdefault(node["project"], {"last_activity": 0, "working": 0, "waiting": 0})
            project["last_activity"] = max(project["last_activity"], node["last_activity"])
            project["working"] += int(node["status"] == "live")
            project["waiting"] += int(node["status"] == "waiting")
            lead = next((a for a in reversed([*path, node]) if a["edge"] == "launched"), family)
            prs.extend(p | {"thread": node["thread"], "root_id": family["id"], "thread_title": node["title"],
                            "project": node["project"], "provider": node["provider"]} for p in node["prs"])
            opens = sum(p["state"] == "open" for p in node["prs"])
            if opens:
                open_prs[lead["id"]] = open_prs.get(lead["id"], 0) + opens
                if lead["id"] == node["id"]:
                    open_prs_own[node["id"]] = opens
            phase = {"waiting": "waiting", "failed": "error"}.get(node["status"])
            if not phase:
                phase = ("review" if opens and node["status"] != "live" else
                         "working" if node["status"] == "live" else "done")
            lead_name = next((a["title"] for a in [lead, *path[-1:]]
                              if a["id"] != node["id"] and a["title"] != node["project"]), None)
            card = {k: node[k] for k in ("id", "title", "project", "provider")} | {
                "root_id": family["id"], "lead": lead_name, "tokens": node["own"], "status": phase,
                "activity": node["finished"] if phase == "done" else node["last_activity"],
                "pr_badge": "1 PR open" if opens else "1 PR merged" if any(p["state"] == "merged" for p in node["prs"]) else None}
            if phase == "review" and opens:
                card["prs"] = [{k: p[k] for k in ("n", "repo", "checks", "review")}
                               for p in node["prs"] if p["state"] == "open"]
            if phase == "error":
                card["error_at"] = node["segs"][-1]["b"]
                card["failure"] = s["failure"]
            cards.append(card)
            if node["status"] != "done":
                attention.append({k: node[k] for k in ("id", "thread", "title", "project", "provider", "model", "status", "doing", "edge")} |
                                 {"root_id": family["id"], "path": path, "failure": s["failure"],
                                  "waiting_kind": s["wait"][0] if s["wait"] else None, "since": s["since"]})
        providers = [{"provider": p, "instance": i, "tokens": tok, "agents": cnt}
                     for (p, i), (tok, cnt) in sorted(prov.items(), key=lambda kv: -kv[1][0])]
        totals = {"agents": len(flat), "tokens": total}
        totals.update({status: sum(n["status"] == status for n in flat) for status in ("live", "waiting", "failed")})
        roots.append({k: family[k] for k in ("id", "title", "project", "provider", "model")} |
                     {"agents": len(flat), "tokens": total})
        families.append({"root_id": family["id"], "totals": totals, "providers": providers, "tree": family})
    order = {"waiting": 0, "failed": 1, "live": 2}
    attention.sort(key=lambda a: (order[a["status"]], a["since"], a["id"]))
    return {"now": NOW, "day_start": TODAY_START, "day_end": TODAY_START + DAY,
            "roots": roots, "attention": attention, "projects": projects,
            "today_by_provider": dict(sorted(today.items())), "families": families[1:], "prs": prs,
            "open_prs": open_prs, "open_prs_own": open_prs_own, "cards": cards} | families[0]


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, "ui", "assets", "demo")
    os.makedirs(out_dir, exist_ok=True)
    fixtures = {"state.json": make_state(),
                "thread.json": make_thread_fixture(),
                "timeline.json": make_timeline_fixture(),
                "lineage.json": make_lineage_fixture()}
    for name, data in fixtures.items():
        path = os.path.join(out_dir, name)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
            f.write("\n")
        print("%s (%d bytes)" % (path, os.path.getsize(path)))


if __name__ == "__main__":
    main()
