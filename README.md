<p align="center"><img src="docs/brand/atlas-icon.svg" alt="Atlas icon: the letter A drawn as an agent map" width="112"></p>

<h1 align="center">ATLAS</h1>

<p align="center"><b>A team of AI agents you can watch think.</b></p>

<p align="center">
  Atlas turns <a href="https://github.com/nanocoai/nanoclaw">NanoClaw</a> into a whole company of Claude agents:
  an orchestrator, project leads, builders, a security reviewer and a tester. Every agent runs in its own container,
  and you watch all of it live on one map.
</p>

<p align="center">
  <img src="docs/screenshots/02-project.jpg" alt="A project team on the Atlas live map: the lead, builders, security and tester, with the agents that are working glowing" width="100%">
</p>

---

## Why Atlas

Most agent setups are a black box. You send a task and wait. Atlas shows you the work as it happens:

- **A live map.** Every agent is a glowing sphere coloured by what it is doing right now: thinking, planning, running a tool, writing a reply, waiting, asleep. The tool it uses floats next to it. When one agent hands work to another, a pulse flies along the thread between them.
- **Replay.** Scrub back through the last 48 hours and watch them at up to 600× speed, hand-over by hand-over, with sound if you like.
- **Teams that ship.** Give Atlas a project and it gets its own team. Archon leads; Tekton builds the app, Porthmeus the integrations, Zographos the design and Rhetor the words; Phylax reviews anything risky; Elenchos tests every build. Only the lead pushes. You get one short report, not fifty messages.
- **You stay in charge of the bill.** Cost per agent and per project for today, this week and this month. Context fill measured against each agent's own limit, and when its prompt cache goes cold.
- **One-click control.** **Pause all** stops every agent and holds their work, as if your plan limit had run out; **Resume** carries on where they stopped. **Compact** shrinks one agent's context on demand.
- **It runs while you sleep.** If the subscription limit stops a turn, the work is held, not dropped, and picks up by itself when the window resets. Idle agents are compacted 5 minutes before their cache expires, so the next answer is cheap.
- **Secure by construction.** It's NanoClaw underneath, so each agent lives in its own Docker container with its own filesystem. Credentials go through the OneCLI gateway, so agents never see a token. The dashboard listens only on loopback or your Tailscale address.

## A tour

<table>
<tr>
<td width="50%"><img src="docs/screenshots/01-map.jpg" alt="The whole system: you, a personal agent, the orchestrator Nous, two projects and a research team"><br><b>The whole system at a glance.</b> You, your personal agent, the orchestrator Nous, and every project and team as one card with a dot per agent. Double-click a card to fly inside.</td>
<td width="50%"><img src="docs/screenshots/06-replay.jpg" alt="Replay at 600x: hand-overs fly between agents"><br><b>Replay.</b> Drag the timeline into the past and press play. Hand-overs fly between agents as they happened, in order, none dropped, even at 600×.</td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/03-agent-details.jpg" alt="Agent details: model, cost, context against its limit, cache expiry, Chat and Compact"><br><b>Everything about one agent.</b> Model, effort, billing, today's cost, context used against <i>its</i> limit, when its cache expires, who it talks to, its latest messages. Chat with leads right here, or Compact them.</td>
<td width="50%"><img src="docs/screenshots/04-details-tab.jpg" alt="Details tab: every agent in a table and tokens by hour"><br><b>The numbers.</b> Every agent in one table, tokens by hour, costs by model and project, plan limits, open pull requests.</td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/05-look.jpg" alt="The Look panel: themes, shapes, thread styles, hand-over animations"><br><b>Make it yours.</b> Five themes (one is colour-blind safe), sphere / hexagon / square / diamond agents, glossy or glass, curved or elbow threads, wave / particles / comet / zap hand-overs.</td>
<td width="50%" align="center"><img src="docs/screenshots/07-phone.jpg" alt="The dashboard on a phone" width="60%"><br><b>On your phone too.</b> Same live map over Tailscale, wherever you are.</td>
</tr>
</table>

Want to try the dashboard before installing anything? It ships with a demo:

```bash
python3 deploy/dashboard/mock.py --serve     # then open http://127.0.0.1:8765/
```

## Quick start

You need a Linux machine (or macOS / WSL2) with Docker, Node.js 22+, pnpm and Python 3, and a Claude subscription or API key.

**1. Install NanoClaw.** Its setup walks you from a fresh machine to a first agent you can message, for example over Telegram:

```bash
git clone https://github.com/mistermobilka-com/atlas.git
cd atlas
bash nanoclaw.sh
```

**2. Configure Atlas.** One file holds everything (time zone, dashboard address, your own chat, role names):

```bash
cp atlas.config.example.json atlas.config.json   # then edit; every key is explained in atlas.config.md
```

**3. Start the dashboard.** Run it as a service (as root, from the checkout; see [`deploy/README.md`](deploy/README.md)):

```bash
install -m 755 deploy/dashboard/atlas-dashboard-web deploy/dashboard/atlas-dashboard /usr/local/bin/
install -m 755 deploy/atlas-pause deploy/atlas-plan-usage /usr/local/sbin/
install -m 644 deploy/dashboard/*.service deploy/dashboard/*.timer deploy/atlas-plan-usage.* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now atlas-dashboard-web.service atlas-dashboard.timer atlas-plan-usage.timer
sudo -u <nanoclaw user> atlas-dashboard-web --url   # prints the link to open once
```

To reach it from your phone, set `dashboard.bind` to the machine's Tailscale address and put your Tailscale login in `dashboard.allowedLogins`.

**4. Give it a team.** Add the credential gateway with NanoClaw's `/add-onecli` skill, sign in to GitHub once, then describe a project and create it:

```bash
sudo atlas-polis-login github                    # one-time device-code sign-in, kept root-only
cp deploy/polis-templates/example.json deploy/polis-templates/myapp.json   # edit: code, title, repos, helpers
atlas-polis create myapp                         # as the NanoClaw user: creates Archon and the team
sudo atlas-polis-login grant-github myapp        # the lead, and only the lead, gets the project's repos
```

From then on, ask your orchestrator for something big and watch it reach the project's lead and fan out to the builders.

**Full guides:**
- [`docs/TEAMS.md`](docs/TEAMS.md): projects, roles, the code process, standing teams, model classes.
- [`atlas.config.md`](atlas.config.md): every setting.
- [`deploy/README.md`](deploy/README.md): every server piece and where it goes.
- [`docs/ATLAS.md`](docs/ATLAS.md): how the layer fits into NanoClaw.

## The cast

| Role | Default name | What it does |
|---|---|---|
| Orchestrator | **Nous** | Takes your big requests and hands whole tasks to leads; projects ask each other through it. |
| Project lead | **Archon** | Owns one project: splits the work, reviews, runs the gates, the only one who pushes and opens PRs. |
| App builder | **Tekton** | Writes the application code in a shared worktree. |
| Integrations | **Porthmeus** | APIs, services and plugins between the app and the outside world. |
| Design | **Zographos** | Screens, components, mockups. |
| Words | **Rhetor** | Docs, copy, prompts and evals. |
| Security | **Phylax** | Reviews risky changes; keeps a backlog of the rest. |
| Tests | **Elenchos** | Tests every build against the real thing and says *pass* or *block*. |

The names are just a theme. Rename every role in `atlas.config.json`.

## How it's built

Atlas is a thin layer on NanoClaw. It adds a few host modules (`src/atlas-*.ts`), small hooks in the agent runner, a single-file dashboard page with a stdlib Python web server, and the team scripts in `deploy/`. The rest is NanoClaw as released, so its docs, skills and channels all apply: see [`docs/nanoclaw/README.md`](docs/nanoclaw/README.md).

## Credits & license

Built on [NanoClaw](https://github.com/nanocoai/nanoclaw) by Gavriel and contributors. All the hard parts (containers, mailboxes, channels, the credential gateway) are theirs.

MIT. See [LICENSE](LICENSE).
