# How Atlas fits into NanoClaw

NanoClaw runs each agent session in its own Docker container. The host process (`src/`) routes messages between channels and agents through two SQLite mailboxes per session: `inbound.db`, which the host writes, and `outbound.db`, which the agent writes. Inside the container the agent runner (`container/agent-runner/`) drives the Claude Agent SDK. Atlas adds a layer on top and changes very little of NanoClaw itself.

```
                ┌──────────────────────── host (src/) ────────────────────────┐
 Telegram …  ⇄  │ router · delivery · sweep          Atlas layer:             │
                │                                     atlas-live  → data/dashboard/live.json, history
                │                                     atlas-dashboard-chat  (unix socket)
                │                                     atlas-pause · atlas-compact · atlas-limit-resume
                └──────────┬──────────────────────────────────────────────────┘
                           │ inbound.db / outbound.db per session
                ┌──────────┴──────────┐
                │ agent container     │  runner + Atlas hooks: limit hold, late answers
                └─────────────────────┘
 deploy/dashboard/atlas-dashboard-web  ── serves index.html + JSON, proxies chat / pause / compact to the socket
 deploy/dashboard/atlas-dashboard      ── details.json: costs, plan limits, open PRs (timer)
 deploy/atlas-polis, atlas-team, …     ── create project teams and standing teams through `ncl`
```

## Host modules (`src/atlas-*.ts`)

| Module | What it does |
|---|---|
| `atlas-config.ts` | Loads `atlas.config.json` (see `atlas.config.md`) and re-reads it every few seconds. |
| `atlas-live.ts` | Once a second, writes `data/dashboard/live.json`: agents, their state and tool, context fill against their limit, when their cache expires, clusters, recent hand-overs, pause state. Keeps 48 hours of history for replay. |
| `atlas-live-transcripts.ts` | Follows the agents' Claude transcripts for the feed, the files they touched, context size (compactions included), and the prompt-cache lifetime. Secrets are masked. |
| `atlas-dashboard-chat.ts`, `atlas-owner-chat.ts` | A Unix socket for the web server: chat with leads through your own chat, Compact. |
| `atlas-pause.ts` | While `data/atlas-paused.json` exists, no container starts: the wake path and the sweep both check it. Messages and due tasks wait. An `allow` list lets chosen sessions through. |
| `atlas-compact.ts`, `atlas-compact-window.ts` | Compact writes `/compact` into an agent's session. Auto-compact does the same for an idle agent shortly before its cache expires. Per-agent compact windows come from `data/compact-windows.json`, and agents with a large window get a larger transcript cap. |
| `atlas-limit-resume.ts` | When the plan's window limit stops a turn, the runner writes a hold instead of dropping the work. Once the window resets, this module re-delivers it, staggered, leads first. You get one notice when the limit hits and one when the agents resume. |
| `atlas-models.ts` | Model labels, which agents bill an API key, and project titles. |

## Runner hooks (`container/agent-runner/src/`)

- `limit-hold.ts` and `rate-limit-state.ts`: notice a turn stopped by the window limit and hold its messages.
- `late-answers.ts`: an answer to a question card that arrives after the agent stopped waiting still reaches the agent, instead of waking the session forever.

## Changes to NanoClaw's own files

The changes are small and marked "Atlas layer" in comments:
- the pause check in `container-runner.ts` and `reconcile-session.ts`;
- the compact-window environment in `providers/claude.ts`;
- a work-status observer in `modules/typing`;
- a hand-over record in `modules/agent-to-agent/agent-route.ts`;
- the start calls in `index.ts`;
- `--rw` mounts in `ncl groups config add-mount`.
