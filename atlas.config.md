# atlas.config.json

One JSON file configures the Atlas layer: the live dashboard, its chat with the leads, Pause all, Compact and the
auto-compact. Copy `atlas.config.example.json` to `atlas.config.json` at the repo root (it is git-ignored) and edit
it. Every key is optional; a missing or broken file means the defaults. Another path: set `ATLAS_CONFIG`. The host
re-reads the file every few seconds; restart `atlas-dashboard-web` after changing `dashboard`.

| Key | Default | Meaning |
|---|---|---|
| `timezone` | `"UTC"` | IANA time zone for "today", "this week" and "this month" in the cost cards and for owner messages. The page itself shows times in the browser's own time zone. |
| `dashboard.bind` | `"127.0.0.1"` | Address the web server listens on. Use the machine's Tailscale address (`tailscale ip -4`) to open the dashboard from your own devices. Avoid `0.0.0.0`: the page and its JSON are readable by anyone who reaches the port. |
| `dashboard.port` | `10260` | Port of the web server. |
| `dashboard.allowedLogins` | `[]` | Tailscale logins (as `tailscale whois` shows them, e.g. `you@example.com`) that may chat, pause and compact when the server is bound to a Tailscale address. Requests from the server itself never count. Empty: only a client on the loopback address with the token from `data/dashboard-token` (created on first start; `atlas-dashboard-web --url` prints the link to open once, which stores it in a cookie). |
| `dashboard.includePeopleInFeed` | `false` | Show in the feed what the agents of `agents.people` say (they talk to other people). |
| `owner.channel` | — | Channel type of your own chat with the bot, e.g. `telegram`. |
| `owner.platformId` | — | That chat's id as stored in `messaging_groups.platform_id`, e.g. `telegram:123456789`. Without `owner` the dashboard has no chat panel. |
| `owner.userId` | the DB owner on that channel | Your namespaced user id, e.g. `telegram:123456789`; messages sent from the dashboard are routed as yours. |
| `roles.*` | the Greek theme | Display names of the roles: `orchestrator` Nous, `lead` Archon, `builder` Tekton, `integrator` Porthmeus, `designer` Zographos, `writer` Rhetor, `security` Phylax, `tester` Elenchos, `researcher` Skopos. Written to `live.json` as `roles`. |
| `agents.orchestrator` | `"orchestrator"` | Folder of the orchestrator agent. Every project and team cluster on the map is entered from it. |
| `agents.personal` | `[]` | Folders of your personal agents (drawn next to you; you may chat with them). |
| `agents.people` | `[]` | Folders of agents that answer other people. Never offered in the chat; their feed is hidden unless `includePeopleInFeed`. |
| `agents.apiKey` | `[]` | Agent group ids or folders billed with an API key instead of the subscription. They are never auto-compacted and their costs are counted apart. The keys of `data/onecli/agent-credentials.json` are added when that file exists. |
| `autoCompact.enabled` | `true` | Compact an idle subscription agent shortly before its prompt cache expires, so its next answer writes a small cache instead of the whole context. |
| `autoCompact.leadMinutes` | `5` | How many minutes before the cache expires the auto-compact fires (1..55). |
| `autoCompact.minTokens` | `60000` | Smaller contexts are not compacted. |
| `poleisRoot` | `../poleis` (next to the checkout) | Folder with one directory per project; `<code>/paused.json` marks a paused project on the map. |
| `prices` | built-in table | USD per million tokens per model id (`input`, `output`, `cache_read`, `cache_write` for the 5-minute cache, `cache_write_1h`), used by `deploy/dashboard/atlas-dashboard` for the cost cards. Check the current prices on the Claude pricing page. |

## Conventions the dashboard reads

- **Roles by folder.** `agents.personal` → personal agent, `agents.orchestrator` → orchestrator, `agents.people` →
  answers people; the lead and member folders of `deploy/team-templates/*.json` → team lead / member; a folder
  `<code>-<role>` for a project code in `deploy/polis-templates/<code>.json` → project agent, and `<code>-archon` is
  that project's lead. Anything else is drawn as a team member.
- **Who you may chat with.** Personal agents, the orchestrator, team leads and project leads, when they run on the
  subscription and `owner` is set.
- **Per-agent compact window.** `data/compact-windows.json` (`{ "<agent group id>": 400000 }`) sets the token count
  at which an agent compacts; the context ring measures against it.
- **Pause all.** The dashboard's button runs `deploy/atlas-pause` (or `ATLAS_PAUSE_CMD`).
