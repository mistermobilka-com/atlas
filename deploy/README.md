# deploy/ — Atlas server pieces

Everything in this folder is an addition on top of NanoClaw. Each row says what a file does and where it goes on
the server. Scripts that run as root are installed as **root-owned copies**, never as links into the checkout (the
checkout belongs to the NanoClaw user, and a link would let that user change what root runs). Scripts that only run
as the NanoClaw user may be run in place.

Settings shared by the scripts: `/etc/atlas/atlas.env` (root-owned, `0644`; template: `atlas.env.example`).
Environment variables with the same names win over it.

## Project teams (poleis), standing teams, knowledge

Guide: [`docs/TEAMS.md`](../docs/TEAMS.md). Runbook for an AI operator: [`POLIS-RUNBOOK.md`](POLIS-RUNBOOK.md).

| File | Installed to | What it does |
|---|---|---|
| `atlas-polis` | `/usr/local/bin/` (`install -m 755`) | Projects (poleis): `create`, `render`, `register`, `probe`, `show`, `pause`, `resume`, `remove`, `archive` as the NanoClaw user; `import <zip>` as root. |
| `atlas-polis-login` | `/usr/local/sbin/` (`install -m 755`) | Root only. Credentials, entered by the owner: `github` (device-code sign-in, kept root-only), `grant-github <polis>`, `create-repo <owner>/<name>` (user or organisation), `secret <polis> <role>`, `forget-github`; `prs` writes `data/open-prs.json`. Never prints a token or puts one on a command line. |
| `atlas-prs.service`, `atlas-prs.timer` | `/etc/systemd/system/` (`systemctl daemon-reload && systemctl enable --now atlas-prs.timer`) | Runs `atlas-polis-login prs` every 15 minutes (the dashboard shows the list). |
| `atlas-team` | `/usr/local/bin/` (`install -m 755`) | Standing teams: `create <team>`, `show`, `remove <team>`. As the NanoClaw user. |
| `atlas-knowledge` | `/usr/local/bin/` (`install -m 755`) | The shared knowledge folder, mounted into every agent at `/workspace/extra/atlas`: `sync`, `show`. As the NanoClaw user; `atlas-polis` and `atlas-team` call it. |
| `model-classes.json` | read in place | Default model and effort per agent class. |
| `polis-templates/<role>.md` | read in place; composed into `groups/<polis>-<role>/instructions.prepend.md` | Atlas-level instructions of a role: `archon`, `tekton`, `porthmeus`, `zographos`, `rhetor`, `phylax`, `elenchos`. |
| `polis-templates/example.json` | read in place (a sample, never created) | A complete polis description to copy. Your own `polis-templates/<code>.json` files sit next to it. |
| `team-templates/*.json`, `team-templates/*.md` | read in place; `.md` copied to `groups/<folder>/instructions.prepend.md` | The `development` team (Electra, Daedalus) and the `research` team (Maia, Zetetes). |
| `polis-handoff-prompt.md` | — | The prompt the owner gives a project's own Claude session to produce the hand-over archive for `import`. |
| `POLIS-RUNBOOK.md` | — | The steps an AI follows to add, check and remove a polis. |
| `atlas.env.example` | `/etc/atlas/atlas.env` (copy, edit, `chown root:root`, `chmod 644`) | Settings for the scripts above. |

Install, as root, from the checkout:

```bash
install -d -m 755 /etc/atlas
install -m 644 deploy/atlas.env.example /etc/atlas/atlas.env   # then edit it
install -m 755 deploy/atlas-polis deploy/atlas-team deploy/atlas-knowledge /usr/local/bin/
install -m 755 deploy/atlas-polis-login /usr/local/sbin/
install -m 644 deploy/atlas-prs.service deploy/atlas-prs.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now atlas-prs.timer
```

Repeat the `install` lines after you pull a new version.

## Other pieces

Configuration of these: `atlas.config.json` at the repo root ([`atlas.config.md`](../atlas.config.md)).

| File | Installed to | What it does |
|---|---|---|
| `dashboard/atlas-dashboard-web` | `/usr/local/bin/` (`install -m 755`), or a symlink into the checkout | The dashboard web server: serves the page and the JSON the host writes to `data/dashboard/`, proxies chat, Pause all and Compact to the host. Listens on `dashboard.bind:dashboard.port` (default `127.0.0.1:10260`). `--url` prints the one-time login link for loopback use. |
| `dashboard/atlas-dashboard-web.service` | `/etc/systemd/system/` | Keeps the web server running as the NanoClaw user. |
| `dashboard/atlas-dashboard` | `/usr/local/bin/` (`install -m 755`) | Writes `data/dashboard/details.json`: costs for today / this week / this month from the agents' transcripts, plan limits, open PRs. |
| `dashboard/atlas-dashboard.service`, `dashboard/atlas-dashboard.timer` | `/etc/systemd/system/` | Run the details writer every minute. |
| `dashboard/index.html` | read in place | The page itself: map, replay, details, look settings. |
| `dashboard/mock.py` | — | Demo data and a local server for the page: `python3 deploy/dashboard/mock.py --serve`, then open `http://127.0.0.1:8765/`. Every name in it is invented. |
| `atlas-pause` | `/usr/local/sbin/` (`install -m 755`) | `on [reason]`, `off`, `status`, `allow <session>…` / `allow --clear`: stop every agent and hold their work, as if the plan limit had run out; the dashboard's Pause all button calls it. |
| `atlas-plan-usage`, `plan-usage/usage.mjs` | `/usr/local/sbin/` (`install -m 755`; keep `plan-usage/` next to it or set `ATLAS_REPO`) | Reads the exact plan-limit percentages (5-hour and weekly windows) with the host user's own Claude login, inside the agent image; writes `data/plan-usage.json`. One run at a time. |
| `atlas-plan-usage.service`, `atlas-plan-usage.timer` | `/etc/systemd/system/` | Run it every 5 minutes. |

Install the dashboard, as root, from the checkout:

```bash
install -m 755 deploy/dashboard/atlas-dashboard-web deploy/dashboard/atlas-dashboard /usr/local/bin/
install -m 755 deploy/atlas-pause deploy/atlas-plan-usage /usr/local/sbin/
install -m 644 deploy/dashboard/*.service deploy/dashboard/*.timer deploy/atlas-plan-usage.service deploy/atlas-plan-usage.timer /etc/systemd/system/
# edit User= and ATLAS_REPO in the unit files if your NanoClaw user or checkout differ
systemctl daemon-reload
systemctl enable --now atlas-dashboard-web.service atlas-dashboard.timer atlas-plan-usage.timer
```
