#!/usr/bin/env python3
"""Demo data for the Atlas dashboard (index.html): a made-up Atlas with two projects and a research team.

Serve the page and every endpoint it reads (live.json, details.json, feed.json, files.json, history.json with its
query parameters, the chat, pause and compact) from one simulation:

    python3 mock.py --serve                 # http://127.0.0.1:8765/
    python3 mock.py --serve --port 9000
    python3 mock.py --serve --no-limits     # no plan limit windows
    python3 mock.py --serve --edge          # add edge cases for testing: HTML in texts, a javascript: link,
                                            # a cost for an agent not on the map, a tiny cost
    python3 mock.py --serve --old           # behave like an older server: no feed/files/history (404) and
                                            # no context/agentsToday/today/chat/pause fields
    python3 mock.py --seed 7                # another simulation (default seed 42: the same demo every time)

The chat, Pause all and Compact need no login here and answer with fake data. live.json carries clusters (two
projects, one team) and the agent fields folder / lead / cluster / context / cache.

File mode (no history.json, it needs query parameters):

    python3 mock.py            # write live.json, details.json, feed.json, files.json next to this file once
    python3 mock.py --loop     # keep rewriting them (live.json every second)

The data comes from one simulation that starts 48 h in the past and keeps running in real time, so live states,
the feed, file activity, the history snapshots / state changes / hand-overs and the timeline summary all agree.
Every name, project, path and message here is invented. Stdlib only.
"""

import argparse
import bisect
import json
import os
import random
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
PAGE = os.path.join(HERE, "index.html")

SUB = "subscription"
API = "api"

HOUR = 3600 * 1000
SNAP_MS = 5 * 60 * 1000
KEEP_MS = 49 * HOUR
MAX_WINDOW = 6 * HOUR

ORBIT = "Orbit CRM"
FIELD = "Field App"

ROLES = {"orchestrator": "Nous", "lead": "Archon", "builder": "Tekton", "integrator": "Porthmeus",
         "designer": "Zographos", "writer": "Rhetor", "security": "Phylax", "tester": "Elenchos",
         "researcher": "Skopos"}


def project_team(code, title):
    """A project: its lead and the six builders, as the project templates create them."""
    rows = [
        ("archon", "Archon", "Opus 5.5", "archon", "high"),
        ("tekton", "Tekton", "Opus 5.5", "helper", "high"),
        ("porthmeus", "Porthmeus", "Sonnet 5.5", "helper", "medium"),
        ("zographos", "Zographos", "Sonnet 5.5", "helper", "medium"),
        ("rhetor", "Rhetor", "Sonnet 5.5", "helper", "low"),
        ("phylax", "Phylax", "Opus 5.5", "helper", "high"),
        ("elenchos", "Elenchos", "Sonnet 5.5", "helper", "medium"),
    ]
    return [dict(id="ag-%s-%s" % (code, key), name=name, project=title, model=model, role=role, effort=effort,
                 billing=SUB, folder="%s-%s" % (code, key)) for key, name, model, role, effort in rows]


AGENTS = [
    dict(id="owner", name="You", project=None, model=None, role="owner"),
    dict(id="ag-iris", name="Iris", project=None, model="Opus 5.5", role="personal", effort="medium", billing=SUB,
         folder="main"),
    dict(id="ag-nous", name="Nous", project=None, model="Fable 5.2", role="manager", effort="high", billing=SUB,
         folder="orchestrator"),
    dict(id="ag-xenia", name="Xenia", project=None, model="Sonnet 5.5", role="people", effort="low", billing=API,
         folder="front-desk"),
    dict(id="ag-metis", name="Metis", project=None, model="Opus 5.5", role="lead", effort="high", billing=SUB,
         folder="research-lead"),
    dict(id="ag-skopos", name="Skopos", project=None, model="Sonnet 5.5", role="member", effort="medium", billing=SUB,
         folder="researcher"),
] + project_team("orbit", ORBIT) + project_team("field-app", FIELD)

FOLDERS = {a["id"]: a.get("folder") for a in AGENTS}
LEADS = {"ag-iris", "ag-nous", "ag-metis", "ag-orbit-archon", "ag-field-app-archon"}
# Project leads compact at a larger window (data/compact-windows.json); the rest at the install-wide 165k.
LIMITS = {"ag-orbit-archon": 400000, "ag-field-app-archon": 400000, "ag-nous": 400000}
DEFAULT_LIMIT = 165000


def members(code):
    return ["ag-%s-%s" % (code, k) for k in ("archon", "tekton", "porthmeus", "zographos", "rhetor", "phylax",
                                              "elenchos")]


CLUSTERS = [
    dict(id="polis:field-app", kind="polis", title=FIELD, lead="ag-field-app-archon", members=members("field-app"),
         entry="ag-nous", paused=False),
    dict(id="polis:orbit", kind="polis", title=ORBIT, lead="ag-orbit-archon", members=members("orbit"),
         entry="ag-nous", paused=False),
    dict(id="team:research", kind="team", title="Research", lead="ag-metis", members=["ag-metis", "ag-skopos"],
         entry="ag-nous", paused=False),
]
CLUSTER_OF = {m: c["id"] for c in CLUSTERS for m in c["members"]}


def project_links(code):
    a = "ag-%s-" % code
    return [
        ("owner", a + "archon"), ("ag-nous", a + "archon"),
        (a + "archon", a + "tekton"), (a + "archon", a + "porthmeus"), (a + "archon", a + "zographos"),
        (a + "archon", a + "rhetor"), (a + "archon", a + "phylax"), (a + "archon", a + "elenchos"),
        (a + "tekton", a + "elenchos"), (a + "phylax", a + "tekton"), (a + "zographos", a + "tekton"),
        (a + "porthmeus", a + "tekton"), (a + "rhetor", a + "zographos"),
    ]


LINKS = [
    ("owner", "ag-iris"),
    ("ag-iris", "ag-nous"),
    ("ag-nous", "ag-iris"),  # duplicate in reverse on purpose: the page must dedupe
    ("ag-iris", "ag-xenia"),
    ("ag-nous", "ag-xenia"),
    ("ag-nous", "ag-metis"),
    ("ag-metis", "ag-skopos"),
] + project_links("orbit") + project_links("field-app")

TOOLS = [
    "Bash", "Read", "Read", "Edit", "Grep", "Write", "WebFetch", "WebSearch", "Task", "TodoWrite",
    "mcp__nanoclaw__send_message", "mcp__nanoclaw__schedule_task",
    "mcp__github__create_pull_request", "mcp__github__get_pull_request_status",
]
FILE_OPS = {"Read": "read", "Grep": "read", "Edit": "write", "Write": "write"}

PATHS = {
    ORBIT: [
        "/workspace/extra/polis/repos/orbit-crm/src/pipeline/DealBoard.tsx",
        "/workspace/extra/polis/repos/orbit-crm/src/pipeline/stages.ts",
        "/workspace/extra/polis/repos/orbit-crm/src/api/contacts/import_csv.ts",
        "/workspace/extra/polis/repos/orbit-crm/src/auth/session.ts",
        "/workspace/extra/polis/repos/orbit-crm/tests/pipeline/stages.test.ts",
        "/workspace/extra/polis/repos/orbit-crm/docs/release-notes/2.4.md",
        "/workspace/extra/polis/repos/orbit-crm/src/reports/forecast/quarterly_forecast_by_owner.ts",
    ],
    FIELD: [
        "/workspace/extra/polis/repos/field-app/app/screens/RouteMap.tsx",
        "/workspace/extra/polis/repos/field-app/app/sync/offline_queue.ts",
        "/workspace/extra/polis/repos/field-app/app/screens/VisitChecklist.tsx",
        "/workspace/extra/polis/repos/field-app/ios/Info.plist",
        "/workspace/extra/polis/repos/field-app/e2e/visit_flow.spec.ts",
        "/workspace/extra/polis/repos/field-app/README.md",
    ],
    None: [
        "/workspace/agent/CLAUDE.md",
        "/workspace/agent/notes/research/vector-db-comparison.md",
        "/workspace/agent/notes/weekly-plan.md",
        "/workspace/extra/knowledge/release-checklist.md",
        "/workspace/agent/drafts/customer-reply.md",
    ],
}

FEED_TO_AGENT = {
    ORBIT: [
        "Handing over: the deal board drags cards between stages twice. Fix it and add a test.",
        "Review of feature/forecast-by-owner: two remarks, the rest is fine.",
        "Security pass done: the CSV import now rejects formulas in cells.",
        "Tests are green on the pipeline branch, ready for the PR.",
        "Release notes for 2.4 drafted, please check the wording of the import section.",
        "Login session now expires after 12 h of inactivity, as planned.",
    ],
    FIELD: [
        "Handing over: the offline queue drops a visit when the app is killed mid-sync.",
        "New route map colours are in, contrast checked for sunlight.",
        "E2E visit flow passes on both simulators.",
        "Found the crash: the checklist assumed a photo is always attached. Fixing.",
        "The store screenshots are ready for review.",
    ],
    None: [
        "Gathered the context, handing over a 4-step plan.",
        "Compared three vector databases: summary in notes/research, recommendation at the top.",
        "Please split this between both projects: one change for the API, one for the app.",
        "Done on my side, check the result and close the task.",
        "Sources collected: 12 papers, 4 of them worth reading in full.",
    ],
}
FEED_TO_OWNER = [
    "Done: Orbit CRM 2.4 is tagged and the release notes are published.",
    "PR #142 is merged, the deal board no longer jumps.",
    "Morning summary: 3 PRs open, 1 waits for your review, nothing urgent.",
    "Your decision is needed: ship the Field App offline mode this week or next?",
    "The research note on vector databases is ready, short version: start with Postgres.",
    "Reminder: the demo for the sales team is tomorrow at 10:00.",
]
FEED_FREE = [
    ("GitHub · PR #142", "Left a review comment: the stage order needs a migration."),
    ("GitHub · PR #57", "Pushed the fix for the offline queue, CI is running."),
    ("email", "Sent the weekly status to the team list."),
    (None, "Note: the context is getting full, saving a digest to memory."),
    (None, "Scheduled a CI check for 18:00."),
]
EDGE_FEED = [
    "<b>Escaping</b> check: <img src=x onerror=alert(1)> must show as text.",
    "No access to the API, token: ***",
]

MODEL_COST = {"Opus 5.5": 1.0, "Fable 5.2": 1.4, "Sonnet 5.5": 0.35}

CHAT_SEED = [
    ("owner", "Good morning. What is on the plate today?"),
    ("agent", "Morning! Three things:\n1. PR #142 waits for your review.\n2. Orbit CRM 2.4 is ready to tag.\n"
              "3. The Field App offline fix is in testing."),
    ("owner", "Ok, start with the release."),
    ("agent", "Tagged 2.4 and published the notes. The project lead will report when the deploy is done."),
]
CHAT_REPLIES = [
    "Got it, on it.",
    "Done. Anything else?",
    "I handed it over to the project lead; I will report back when it is finished.",
    "Short answer: yes. Longer one:\n- the tests are green\n- the branch is pushed\n- the PR waits for review",
]
EDGE_CHAT = "<b>not bold</b> <img src=x onerror=alert(1)> stays plain text."


class Chat:
    """Fake owner <-> lead conversations for the dashboard chat."""

    def __init__(self, sim, edge=False):
        self.sim = sim
        self.edge = edge
        self.lock = threading.Lock()
        self.current = "ag-iris"
        self.seq = 0
        self.conv = {}
        t = now_ms() - 3 * HOUR
        for aid in sorted(LEADS):
            self.conv[aid] = [self.msg(t + i * 90000, frm, text) for i, (frm, text) in enumerate(CHAT_SEED)]

    def msg(self, t, frm, text):
        self.seq += 1
        return {"id": "m%d" % self.seq, "t": t, "from": frm, "text": text}

    def name(self, aid):
        a = self.sim.by_id.get(aid)
        if not a:
            return aid
        p = a.spec.get("project")
        return a.spec["name"] + (" · " + p if p and a.spec["name"] == "Archon" else "")

    def state(self, limits=True):
        t = now_ms()
        lim = [
            {"label": "5 hours", "pct": 34, "resetsAt": t + 3 * HOUR + 12 * 60000},
            {"label": "Week", "pct": 51, "resetsAt": t + 3 * 24 * HOUR},
            {"label": "Week Opus", "pct": 63, "resetsAt": t + 3 * 24 * HOUR},
        ] if limits else []
        return {"ok": True, "channel": "telegram", "current": self.current,
                "leads": [{"id": i, "name": self.name(i), "key": FOLDERS.get(i) or i} for i in sorted(LEADS)],
                "limits": lim}

    def history(self, aid, limit):
        a = self.sim.by_id.get(aid)
        window = LIMITS.get(aid, DEFAULT_LIMIT)
        ctx = a.ctx if a and a.ctx is not None else 0.04
        with self.lock:
            msgs = list(self.conv.get(aid, []))[-limit:]
        return {"ok": True, "agent": aid, "current": self.current == aid, "messages": msgs,
                "context": {"used": int(ctx * window), "window": window, "share": round(ctx, 3)}}

    def send(self, aid, text):
        with self.lock:
            switched = self.current != aid
            self.current = aid
            self.conv.setdefault(aid, []).append(self.msg(now_ms(), "owner", text))
        notice = "You are now talking to %s." % self.name(aid) if switched else None
        replies = CHAT_REPLIES + ([EDGE_CHAT] if self.edge else [])

        def answer():
            with self.lock:
                self.conv[aid].append(self.msg(now_ms(), "agent", random.choice(replies)))

        threading.Timer(1.5, answer).start()
        return {"ok": True, "switched": switched, "notice": notice}


def now_ms():
    return int(time.time() * 1000)


def night(t):
    return datetime.fromtimestamp(t / 1000).hour < 7


class Ag:
    def __init__(self, spec):
        self.spec = spec
        self.id = spec["id"]
        self.state = "sleep"
        self.tool = None
        self.tool_t = None
        self.next_t = 0
        self.turns = 0
        self.tools_in_turn = 0
        self.ctx = None          # share of the agent's compact limit, 0..1
        self.answer_t = None     # time of its latest answer: the prompt cache is warm from there
        self.compacted = False   # just compacted: no warm cache until the next answer


class Sim:
    """One simulation from 48 h ago up to now, advanced lazily on demand."""

    def __init__(self, seed=42, edge=False):
        self.rng = random.Random(seed)
        self.edge = edge
        self.lock = threading.Lock()
        self.ags = [Ag(s) for s in AGENTS]
        self.by_id = {a.id: a for a in self.ags}
        self.partners = {a.id: set() for a in self.ags}
        for a, b in LINKS:
            self.partners[a].add(b)
            self.partners[b].add(a)
        # History: tuples in time order. ('s', t, agent, state, tool) | ('f', t, from, to, id)
        self.ev, self.ts = [], []
        self.snaps, self.snap_ts = [], []      # (t, {id: {state, tool}})
        self.flows = []                        # (t, from, to, id) for live.json events
        self.feed = []
        self.files = []
        self.cost = []                         # (t, agent, usd, tokens)
        self.seq = 0
        self.paused = None                     # {"since", "reason"} while "Pause all" is on
        t0 = now_ms() - 48 * HOUR - 10 * 60000
        r = self.rng
        owner = self.by_id["owner"]
        owner.state = "idle"
        owner.next_t = float("inf")
        for a in self.ags:
            if a.id == "owner":
                continue
            a.state = r.choice(["sleep", "sleep", "idle", "think"])
            a.turns = r.randint(1, 4) if a.state != "sleep" else 0
            a.ctx = round(r.uniform(0.05, 0.5), 3) if a.state != "sleep" else None
            a.next_t = t0 + r.randint(1000, 60000)
        self.owner_next = t0 + r.randint(60000, 300000)
        self.snap_next = (t0 // SNAP_MS + 1) * SNAP_MS
        self.t = t0
        self.run_until(now_ms())

    # -- recording -------------------------------------------------------
    def add(self, e):
        self.ev.append(e)
        self.ts.append(e[1])

    def set(self, a, t, state, tool=None):
        a.state = state
        a.tool = tool
        a.tool_t = t if tool else None
        self.add(("s", t, a.id, state, tool))

    def flow(self, t, frm, to):
        self.seq += 1
        fid = "a2a-%d-%d" % (t, self.seq)
        self.add(("f", t, frm, to, fid))
        self.flows.append((t, frm, to, fid))
        dst = self.by_id.get(to)
        if dst and dst.id != "owner":
            if dst.state == "sleep" and self.rng.random() < 0.5:
                dst.next_t = min(dst.next_t, t + self.rng.randint(600, 2500))
            elif dst.state == "idle" and self.rng.random() < 0.6:
                dst.turns = max(dst.turns, 1)
                dst.next_t = min(dst.next_t, t + self.rng.randint(800, 3000))

    # -- behaviour ---------------------------------------------------------
    def grow(self, a, t, lo, hi):
        """The context grows with every answer; near the limit it is compacted to a short summary."""
        a.ctx = min(0.97, (a.ctx or 0.05) + self.rng.uniform(lo, hi))
        a.answer_t = t
        a.compacted = False
        if a.ctx > 0.92:
            self.compact(a, t)

    def compact(self, a, t):
        a.ctx = round(self.rng.uniform(0.03, 0.08), 3)
        a.answer_t = t
        a.compacted = True

    def think(self, a, t, new_turn):
        if new_turn:
            a.tools_in_turn = 0
        self.set(a, t, "think")
        a.next_t = t + self.rng.randint(2000, 8000)

    def use_tool(self, a, t):
        r = self.rng
        tool = r.choice(TOOLS)
        self.set(a, t, "tool", tool)
        a.tools_in_turn += 1
        a.next_t = t + r.randint(2000, 12000)
        self.grow(a, t, 0.003, 0.02)
        op = FILE_OPS.get(tool)
        if op and r.random() < 0.6:
            paths = PATHS.get(a.spec.get("project")) or PATHS[None]
            self.files.append({"t": t, "agent": a.id, "path": r.choice(paths), "op": op})

    def reply(self, a, t):
        r = self.rng
        self.set(a, t, "reply")
        a.next_t = t + r.randint(2000, 5000)
        self.grow(a, t, 0.01, 0.06)
        usd = r.uniform(0.001, 0.012) * MODEL_COST.get(a.spec.get("model"), 0.5)
        self.cost.append((t, a.id, usd, int(usd * 260000)))
        partners = sorted(self.partners[a.id])
        x = r.random()
        if x < 0.15:
            dest, text = r.choice(FEED_FREE)
            self.feed.append({"t": t, "agent": a.id, "to": dest, "text": text})
            return
        if "owner" in partners and x < 0.42:
            to = "owner"
        elif x > 0.93:
            to = r.choice([b.id for b in self.ags if b.id not in (a.id, "owner")])  # no thread: temp line
        else:
            pick = [p for p in partners if p != "owner"] or partners
            to = r.choice(pick)
        self.flow(t, a.id, to)
        pool = FEED_TO_OWNER if to == "owner" else FEED_TO_AGENT.get(a.spec.get("project")) or FEED_TO_AGENT[None]
        if self.edge and r.random() < 0.1:
            pool = EDGE_FEED
        self.feed.append({"t": t, "agent": a.id, "to": to, "text": r.choice(pool)[:200]})
    def advance(self, a, t):
        r = self.rng
        s = a.state
        if s == "sleep":
            self.set(a, t, "start")
            a.ctx = round(r.uniform(0.04, 0.18), 3)
            a.turns = max(a.turns, r.randint(1, 4))
            a.next_t = t + r.randint(1500, 4000)
        elif s in ("start", "idle"):
            if s == "idle" and a.turns <= 0:
                self.set(a, t, "sleep")
                a.next_t = t + int(r.uniform(3 * 60000, 20 * 60000) * (3 if night(t) else 1))
            else:
                self.think(a, t, True)
        elif s == "think":
            x = r.random()
            if x < 0.01:
                self.set(a, t, "error")
                a.turns = 0
                a.next_t = t + r.randint(15000, 90000)
            elif x < 0.16:
                self.set(a, t, "plan")
                a.next_t = t + r.randint(3000, 8000)
            elif x < 0.7 or a.tools_in_turn == 0:
                self.use_tool(a, t)
            else:
                self.reply(a, t)
        elif s == "plan":
            self.use_tool(a, t)
        elif s == "tool":
            if r.random() < 0.35:
                self.use_tool(a, t)
            else:
                self.think(a, t, False)
        elif s == "reply":
            a.turns -= 1
            self.set(a, t, "idle")
            a.next_t = t + (r.randint(3000, 25000) if a.turns > 0 else r.randint(20000, 90000))
        elif s == "error":
            a.turns = 0
            self.set(a, t, "idle")
            a.next_t = t + r.randint(5000, 20000)
        else:
            self.set(a, t, "idle")
            a.next_t = t + 5000

    def snapshot(self, t):
        st = {a.id: {"state": a.state, "tool": a.tool} for a in self.ags}
        self.snaps.append((t, st))
        self.snap_ts.append(t)

    def run_until(self, until):
        r = self.rng
        while True:
            a = min(self.ags, key=lambda x: x.next_t)
            t = min(a.next_t, self.owner_next, self.snap_next)
            if t > until:
                break
            t = int(t)
            if t == self.snap_next:
                self.snapshot(t)
                self.snap_next += SNAP_MS
            elif t == self.owner_next:
                self.flow(t, "owner", r.choice(sorted(self.partners["owner"])))
                self.owner_next = t + int(r.uniform(3 * 60000, 15 * 60000) * (3 if night(t) else 1))
            else:
                self.advance(a, t)
        self.t = until
        self.prune()

    def prune(self):
        cut = self.t - KEEP_MS
        if self.ts and self.ts[0] < cut - HOUR:
            i = bisect.bisect_left(self.ts, cut)
            del self.ev[:i], self.ts[:i]
            j = max(0, bisect.bisect_left(self.snap_ts, cut) - 1)
            del self.snaps[:j], self.snap_ts[:j]
            self.flows = [f for f in self.flows if f[0] >= cut]
            self.files = [f for f in self.files if f["t"] >= cut]
            self.cost = [c for c in self.cost if c[0] >= cut]
        self.feed = self.feed[-200:]

    # -- views ---------------------------------------------------------------
    @staticmethod
    def fmt(e):
        if e[0] == "s":
            return {"t": e[1], "kind": "state", "agent": e[2], "state": e[3], "tool": e[4]}
        return {"t": e[1], "kind": "flow", "from": e[2], "to": e[3]}


    def context_fields(self, a, t):
        limit = LIMITS.get(a.id, DEFAULT_LIMIT)
        if a.ctx is None:
            return {"context": None, "contextUsed": None, "contextLimit": limit, "cacheUntil": None}
        ttl = 5 * 60000 if a.spec.get("billing") == API else HOUR
        until = a.answer_t + ttl if a.answer_t and not a.compacted else None
        return {"context": round(a.ctx, 3), "contextUsed": int(a.ctx * limit), "contextLimit": limit,
                "cacheUntil": until if until and until > t else None}

    def live(self, old=False):
        t = now_ms()
        out = []
        for a in self.ags:
            d = {k: v for k, v in a.spec.items() if k != "folder"}
            d["state"] = a.state
            d["tool"] = a.tool
            if self.paused and a.id != "owner":
                d["state"], d["tool"] = "sleep", None
            if not old:
                if a.id != "owner":
                    d.update(self.context_fields(a, t))
                d["toolStartedAt"] = a.tool_t if d["tool"] else None
                d["folder"] = FOLDERS.get(a.id)
                d["lead"] = a.id in LEADS
                d["cluster"] = CLUSTER_OF.get(a.id)
            out.append(d)
        events = [{"id": f[3], "t": f[0], "from": f[1], "to": f[2]} for f in self.flows[-50:]]
        res = {"t": t, "agents": out, "links": [{"from": a, "to": b} for a, b in LINKS], "events": events}
        if not old:
            res["clusters"] = CLUSTERS
            res["paused"] = self.paused
            res["roles"] = ROLES
        return res

    def compact_now(self, aid):
        a = self.by_id.get(aid)
        if not a or aid == "owner":
            return 400, {"ok": False, "error": "unknown agent"}
        if self.paused:
            return 409, {"ok": False, "error": "Atlas is paused"}
        if a.state in ("start", "think", "plan", "tool", "reply"):
            return 409, {"ok": False, "error": "the agent is working; compact it when it is idle"}
        self.compact(a, now_ms())
        return 200, {"ok": True, "agent": aid, "sessionId": "sess-demo-%s" % aid}

    def history(self, frm, to):
        evs = []
        k = bisect.bisect_right(self.snap_ts, frm) - 1
        lead = None
        if k >= 0:
            lead = self.snap_ts[k]
            evs.append({"t": lead, "kind": "snap", "states": self.snaps[k][1]})
        i = bisect.bisect_left(self.ts, frm)
        j = bisect.bisect_right(self.ts, to)
        ks = bisect.bisect_left(self.snap_ts, frm)
        ke = bisect.bisect_right(self.snap_ts, to)
        snaps = [(self.snap_ts[x], self.snaps[x][1]) for x in range(ks, ke) if self.snap_ts[x] != lead]
        rest = [self.fmt(e) for e in self.ev[i:j]] + [{"t": s[0], "kind": "snap", "states": s[1]} for s in snaps]
        rest.sort(key=lambda e: (e["t"], 0 if e["kind"] == "snap" else 1))
        return {"from": frm, "to": to, "events": evs + rest}

    def summary(self):
        to = now_ms()
        frm = to - 48 * HOUR
        i = bisect.bisect_left(self.ts, frm)
        evs = []
        for e in self.ev[i:]:
            if e[0] == "f" or e[3] in ("start", "error"):
                evs.append(self.fmt(e))
        return {"from": frm, "to": to, "events": evs}

    def feed_json(self):
        return {"generatedAt": now_ms(), "items": self.feed[-100:]}

    def files_json(self):
        cut = now_ms() - 48 * HOUR
        return {"generatedAt": now_ms(), "items": [f for f in self.files if f["t"] >= cut][-500:]}

    def today(self):
        midnight = int(datetime.now().replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
        per, usd, tok = {}, 0.0, 0
        for t, ag, u, k in self.cost:
            if t >= midnight:
                per[ag] = per.get(ag, 0.0) + u
                usd += u
                tok += k
        per = {k: round(v * 9, 4) for k, v in per.items()}
        if self.edge:
            per["ag-ghost"] = 1.23          # not on the map: the page must ignore it
            per["ag-xenia"] = 0.003         # below $0.005: the badge must stay hidden
        return per, {"tokens": tok * 9, "usd": round(usd * 9, 2)}


def cost_block(label, scale, rng, start):
    sub = [
        {"model": "Opus 5.5", "usd": round(rng.uniform(4, 9) * scale, 2), "requests": int(rng.randint(80, 160) * scale)},
        {"model": "Fable 5.2", "usd": round(rng.uniform(2, 5) * scale, 2), "requests": int(rng.randint(20, 60) * scale)},
        {"model": "Sonnet 5.5", "usd": round(rng.uniform(1, 3) * scale, 2), "requests": int(rng.randint(60, 180) * scale)},
    ]
    api = [{"model": "Sonnet 5.5", "usd": round(rng.uniform(0.2, 0.8) * scale, 2),
            "requests": int(rng.randint(10, 40) * scale)}]
    total = sum(x["usd"] for x in sub) + sum(x["usd"] for x in api)
    projects = [
        {"name": ORBIT, "usd": round(total * 0.42, 2)},
        {"name": FIELD, "usd": round(total * 0.31, 2)},
        {"name": "No project", "usd": round(total * 0.27, 2)},
    ]
    parts = {"input": round(total * 0.05, 2), "output": round(total * 0.3, 2),
             "cacheWrite": round(total * 0.45, 2), "cacheRead": round(total * 0.2, 2)}
    since = "" if label == "today" else " · since " + (start.strftime("%-d %b") if label == "this month"
                                                         else start.strftime("%a %-d %b, %H:%M"))
    return {"period": label + since, "from": int(start.timestamp() * 1000), "subscription": sub, "apiKey": api,
            "projects": projects, "parts": parts}


def details(with_limits=True, edge=False, seed=42):
    rng = random.Random(seed)
    now = datetime.now()
    t = now_ms()
    hour0 = now.replace(minute=0, second=0, microsecond=0)
    leaders = ["Nous", "Iris", "Metis", "Archon", "Tekton", "Zographos"]
    hours = []
    for i in range(24):
        start = hour0 - timedelta(hours=23 - i)
        nt = start.hour < 7
        k = 0.15 if nt else rng.uniform(0.4, 1.0)
        req = int(rng.randint(4, 40) * k) + (0 if nt else 1)
        hours.append({
            "start": int(start.timestamp() * 1000),
            "input": int(rng.randint(60000, 320000) * k),
            "output": int(rng.randint(6000, 40000) * k),
            "cacheRead": int(rng.randint(400000, 2600000) * k),
            "requests": req,
            "leader": rng.choice(leaders) if req else None,
        })
    days = []
    for i in range(7):
        d = (now - timedelta(days=6 - i)).date()
        tok = rng.randint(2500000, 9000000)
        days.append({"day": d.isoformat(), "tokens": tok, "usd": round(tok / 1e6 * rng.uniform(1.2, 2.4), 2)})
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    week = today - timedelta(days=today.weekday())
    month = today.replace(day=1)
    costs = {"today": cost_block("today", 1, rng, today),
             "week": cost_block("this week", 1 + today.weekday() * 0.9, rng, week),
             "month": cost_block("this month", 1 + (today.day - 1) * 0.85, rng, month)}
    limits = None
    if with_limits:
        limits = {"windows": [
            {"name": "5 hours", "percent": 34, "resetsAt": t + 3 * HOUR + 12 * 60000},
            {"name": "Week", "percent": 51, "resetsAt": t + 3 * 24 * HOUR},
            {"name": "Week Opus", "percent": 63, "resetsAt": t + 3 * 24 * HOUR},
        ]}
    prs = [
        {"project": ORBIT, "repo": "example/orbit-crm", "number": 142,
         "title": "Deal board: keep the card order when dragging between stages",
         "url": "https://github.com/example/orbit-crm/pull/142", "checks": "success"},
        {"project": ORBIT, "repo": "example/orbit-crm", "number": 145,
         "title": "Quarterly forecast by owner", "url": "https://github.com/example/orbit-crm/pull/145",
         "checks": "pending"},
        {"project": FIELD, "repo": "example/field-app", "number": 57,
         "title": "Offline queue: survive an app kill mid-sync", "url": "https://github.com/example/field-app/pull/57",
         "checks": "failure"},
    ]
    if edge:
        prs.append({"project": FIELD, "repo": "example/field-app", "number": 58,
                    "title": "Escaping check <script>alert(1)</script>", "url": "javascript:alert(1)", "checks": None})
    watchdog = [
        {"t": t - 3 * 3600000, "text": "Field App: CI runner did not answer within 120 s, retried"},
        {"t": t - 26 * 3600000, "text": "disk /var is 81% full"},
    ]
    return {
        "generatedAt": t,
        "timezone": "UTC",
        "hours": hours,
        "days": days,
        "cost": costs["today"],
        "costs": costs,
        "limits": limits,
        "prs": prs,
        "watchdog": watchdog,
    }


class App:
    def __init__(self, limits=True, old=False, edge=False, seed=42):
        self.sim = Sim(seed=seed, edge=edge)
        self.limits = limits
        self.old = old
        self.edge = edge
        self.seed = seed
        self.det = None
        self.det_t = 0
        self.chat = Chat(self.sim, edge=edge)

    def details(self):
        if not self.det or time.time() - self.det_t >= 60:
            self.det = details(self.limits, self.edge, self.seed)
            self.det_t = time.time()
        d = dict(self.det)
        if self.old:
            d.pop("costs", None)
        else:
            per, today = self.sim.today()
            d["agentsToday"] = per
            d["today"] = today
        return d

    def tick(self):
        self.sim.run_until(now_ms())


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def make_handler(app, verbose):
    class Handler(BaseHTTPRequestHandler):
        server_version = "AtlasMock/3"

        def log_message(self, fmt, *args):
            if verbose:
                sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

        def send(self, code, body, ctype="application/json; charset=utf-8"):
            if isinstance(body, (dict, list)):
                body = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            u = urlparse(self.path)
            p, q = u.path, parse_qs(u.query)
            if p in ("/", "/index.html"):
                with open(PAGE, "rb") as f:
                    return self.send(200, f.read(), "text/html; charset=utf-8")
            new = p in ("/feed.json", "/files.json", "/history.json")
            if app.old and new:
                return self.send(404, {"error": "not found"})
            with app.sim.lock:
                app.tick()
                if p == "/live.json":
                    return self.send(200, app.sim.live(app.old))
                if p == "/details.json":
                    return self.send(200, app.details())
                if p == "/feed.json":
                    return self.send(200, app.sim.feed_json())
                if p == "/files.json":
                    return self.send(200, app.sim.files_json())
                if p == "/history.json":
                    if q.get("summary"):
                        return self.send(200, app.sim.summary())
                    try:
                        frm = int(q["from"][0])
                        to = int(q["to"][0])
                    except (KeyError, ValueError, IndexError):
                        return self.send(400, {"error": "from and to (ms) are required"})
                    if to < frm or to - frm > MAX_WINDOW:
                        return self.send(400, {"error": "window must be 0..6 h"})
                    return self.send(200, app.sim.history(frm, to))
            if p == "/chat/state" and not app.old:
                return self.send(200, app.chat.state(app.limits))
            if p == "/chat/history" and not app.old:
                aid = (q.get("agent") or [""])[0]
                if aid not in LEADS:
                    return self.send(400, {"ok": False, "error": "not a lead"})
                try:
                    limit = max(1, min(200, int((q.get("limit") or ["60"])[0])))
                except ValueError:
                    limit = 60
                return self.send(200, app.chat.history(aid, limit))
            return self.send(404, {"ok": False, "error": "not found"})

        def do_POST(self):
            p = urlparse(self.path).path
            if p not in ("/chat/send", "/pause", "/compact") or app.old:
                return self.send(404, {"ok": False, "error": "not found"})
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(min(n, 65536)).decode("utf-8")) if n else {}
            except (ValueError, UnicodeDecodeError):
                return self.send(400, {"ok": False, "error": "bad JSON"})
            if self.headers.get("X-Atlas-Chat") != "1":
                return self.send(403, {"ok": False, "error": "missing header"})
            if not isinstance(body, dict):
                return self.send(400, {"ok": False, "error": "bad JSON"})
            if p == "/pause":
                if not isinstance(body.get("paused"), bool):
                    return self.send(400, {"ok": False, "error": "paused must be true or false"})
                with app.sim.lock:
                    app.sim.paused = ({"since": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "reason": "paused from the dashboard"}
                                      if body["paused"] else None)
                return self.send(200, {"ok": True, "paused": body["paused"], "message": "demo"})
            aid = str(body.get("agent") or "")
            if p == "/compact":
                with app.sim.lock:
                    app.tick()
                    return self.send(*app.sim.compact_now(aid))
            text = body.get("text")
            if aid not in LEADS:
                return self.send(400, {"ok": False, "error": "not a lead"})
            if not isinstance(text, str) or not text.strip() or len(text) > 4000:
                return self.send(400, {"ok": False, "error": "text must be 1..4000 characters"})
            if text.strip() == "/503":
                return self.send(503, {"ok": False, "error": "host is down"})
            return self.send(200, app.chat.send(aid, text))

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--serve", action="store_true", help="serve the page and all endpoints over HTTP")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--old", action="store_true", help="act like an older server (no new endpoints / fields)")
    ap.add_argument("--loop", action="store_true", help="file mode: keep rewriting the JSON files")
    ap.add_argument("--no-limits", action="store_true", help="no plan limit windows")
    ap.add_argument("--limits", action="store_true", help=argparse.SUPPRESS)  # the default now; kept for old scripts
    ap.add_argument("--edge", action="store_true", help="add edge cases (HTML in texts, bad links, ghost costs)")
    ap.add_argument("--seed", type=int, default=42, help="simulation seed (default 42)")
    ap.add_argument("--verbose", action="store_true", help="log every request")
    args = ap.parse_args()

    t = time.time()
    app = App(limits=not args.no_limits, old=args.old, edge=args.edge, seed=args.seed)
    print("simulated 48 h in %.1f s (%d history events)" % (time.time() - t, len(app.sim.ev)), file=sys.stderr)

    if args.serve:
        srv = ThreadingHTTPServer((args.host, args.port), make_handler(app, args.verbose))
        print("serving http://%s:%d/%s" % (args.host, args.port, "  (old-server mode)" if args.old else ""),
              file=sys.stderr)
        try:
            srv.serve_forever()
        except KeyboardInterrupt:
            print("stopped", file=sys.stderr)
        return

    def write_all():
        with app.sim.lock:
            app.tick()
            write_json(os.path.join(HERE, "live.json"), app.sim.live(app.old))
            write_json(os.path.join(HERE, "details.json"), app.details())
            if not args.old:
                write_json(os.path.join(HERE, "feed.json"), app.sim.feed_json())
                write_json(os.path.join(HERE, "files.json"), app.sim.files_json())

    write_all()
    print("wrote JSON files to", HERE)
    if not args.loop:
        return
    try:
        while True:
            time.sleep(1)
            write_all()
    except KeyboardInterrupt:
        print("stopped", file=sys.stderr)


if __name__ == "__main__":
    main()
