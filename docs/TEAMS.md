# Teams and projects in Atlas

One agent is great. A small company of agents that each know their job, hand work to each other and never step
on each other's toes is better. This guide explains how Atlas organises its agents into **teams** and
**projects (poleis)**, and how to start your own.

```
                         you (the owner)
                        /        |        \
            your chat with      dashboard      direct chat with an Archon
            your personal agent                 (optional /agent <code>)
                        \        |        /
                          Nous — the orchestrator
               hands whole tasks to leads, relays between projects
              /               |                    \
   Electra (dev lead)   Maia (research lead)    Archon · Orbit CRM  ← a polis
        |                     |                 /   |    |    |    \
   Daedalus (dev)       Zetetes (research)  Tekton Porthmeus Zographos Phylax Elenchos
                                            build   integrate  design   guard  test
```

## The ideas

**The orchestrator — Nous.** One agent that takes a task from you, decides who should do it and hands it over
*once and whole*: the goal and what done looks like. It does not micro-manage steps. It passes results back to you,
and it is the only road between projects.

**Leads.** Every group of agents has exactly one lead. Only the lead takes tasks from outside the group, only the
lead talks to its members, and only the lead reports back. Members return results and questions, never tasks.

**Standing teams** are small and generic: a *development* team (Electra, the lead, and Daedalus, the developer)
and a *research* team (Maia and Zetetes, the researcher). Nous gives them one-off jobs: "write me a script that…",
"find out whether…".

**Poleis** (singular *polis*, Greek for city-state) are long-lived projects. Each has its own folder, its own
repositories, its own memory and its own crew. Its lead is the **Archon**. A polis remembers: decisions, open work,
how the code is laid out. You can talk to an Archon directly about its project, or let Nous route work to it.

**Roles, not names.** Project agents have no personal names; they are told apart by role and project
("Archon · Orbit CRM", folder `orbit-archon`). The roles are shared by every polis:

| Role | Meaning | What it does | Writes code? |
|---|---|---|---|
| **Archon** | ruler | Runs the project: plans, splits work, reviews, pushes branches, opens pull requests, talks to you and to Nous. | yes, and is the only one who pushes |
| **Tekton** | builder | Builds the application itself: shell, core modules, their tests. | yes (commits only) |
| **Porthmeus** | ferryman | Builds what crosses a boundary: extensions, bridges, API clients, webhooks, plugins. | yes (commits only) |
| **Zographos** | painter | Owns the look: design system, mockups (light and dark), UI components. | yes (commits only) |
| **Rhetor** | speaker | Owns the words: the product's prompts and tool descriptions with an evaluation set, and the documentation. | yes (commits only) |
| **Phylax** | guard | Security review of risky changes; keeps a threat model; verdict pass / pass with notes / block. | no |
| **Elenchos** | examination | Tests the build that is about to reach you: attack tests on what changed. | no |

A polis can be just an Archon, or an Archon plus any of these helpers. Need another role? See "A new role" in
[`deploy/POLIS-RUNBOOK.md`](../deploy/POLIS-RUNBOOK.md).

**Peers.** With `"peers": true`, helpers of a polis may message each other directly (the tester sends a finding
straight to the builder who owns the code; the designer and a builder agree on a component). They still never
assign each other work, and they tell the Archon one line per decision, not the back-and-forth.

## Requirements

- **NanoClaw** with this repository's changes, running as a normal user (called *the NanoClaw user* below), with
  `ncl` on that user's path.
- **The OneCLI credential gateway** — install it with the upstream skill **`/add-onecli`**. Every credential an
  agent uses (GitHub, any outside service) lives only in the gateway; agents never see a token.
- **`ncl groups config add-mount --rw`** — the Atlas change in `src/cli/resources/groups.ts` that lets a mount be
  requested read-write (the mount allowlist still decides). Upstream NanoClaw has only read-only mounts from the CLI;
  `atlas-polis create` stops with a clear message if the flag did not take.
- **An orchestrator agent** — an agent group with folder `orchestrator` (or set `ATLAS_PARENT`), and **your personal
  agent** wired to your chat (set `ATLAS_OWNER_AGENT` to its folder). The Archon of every polis gets a copy of that
  chat as its `owner` destination.
- **The GitHub CLI (`gh`)** on the server, only for the one-time GitHub sign-in.
- Python 3 on the server (the scripts use only the standard library).

Install the scripts and settings as [`deploy/README.md`](../deploy/README.md) shows. The minimum in
`/etc/atlas/atlas.env`:

```bash
ATLAS_REPO=/home/you/nanoclaw      # the checkout
ATLAS_PARENT=orchestrator          # Nous' folder
ATLAS_OWNER_AGENT=dm-with-you      # your personal agent's folder
```

## Your first project, from `example.json`

`deploy/polis-templates/example.json` describes a made-up project, **Orbit CRM**, with an Archon and five
helpers. Make it yours:

1. **Copy and edit.**
   ```bash
   cp deploy/polis-templates/example.json deploy/polis-templates/orbit.json
   ```
   Set `"polis"` to the file name (`orbit`), the `title`, a one-line `summary`, your repositories in `repos`
   (`owner/name`), and drop the helpers you do not need (also drop their `memory:<role>` mount from the Archon).
   `services` lists outside sign-ins an agent will need; remove the sample entry if you have none.

2. **Check it without touching anything.**
   ```bash
   atlas-polis render orbit --out /tmp/orbit-render
   ```
   It validates the description and writes every agent's composed instructions to `/tmp/orbit-render/` so you can
   read exactly what each agent will be told. It exits non-zero on any problem.

3. **Give the Archon its project brief (optional, recommended).** Whatever you write to
   `<poleis>/orbit/seed/archon.md` is appended to the Archon's instructions: what the project is, its rules, what
   done means. For a helper, `seed/<role>.md` becomes its `memory/instructions.md`, which the Archon maintains.

4. **Create it**, as the NanoClaw user:
   ```bash
   atlas-polis create orbit
   ```
   This makes the project folder, the agents, their instructions, memory, models, packages, mounts and every
   message route (you ⇄ Archon, Nous ⇄ Archon, Archon ⇄ helpers). Safe to repeat; `--force` rebuilds instructions
   from the templates.

5. **Connect GitHub** (as root, see below): `atlas-polis-login grant-github orbit`.

6. **Introduce it to Nous and check it:**
   ```bash
   atlas-polis register        # adds the project to Nous' (and your agent's) list
   atlas-polis probe orbit     # silent check: the Archon writes a report, every helper answers
   ```

Now ask Nous "Orbit: add a CSV export of contacts", or talk to the Archon directly.

### From an existing project: the hand-over archive

If the project already lives in another Claude session or repository with its own notes, paste
[`deploy/polis-handoff-prompt.md`](../deploy/polis-handoff-prompt.md) into that session. It produces
`atlas-handoff-<code>.zip`: a passport (`POLIS.md` with a JSON descriptor), the environment, the accesses needed
(names only), instructions and memory for each agent, and the project files. Then, as root:

```bash
atlas-polis import atlas-handoff-orbit.zip
```

Import unpacks into a quarantine folder, refuses unsafe archives, **stops on anything that looks like a
credential**, writes the description, lays out the files, creates the agents, grants GitHub, registers the polis and
runs the probe — usually in a couple of minutes. The AI-operator version of all this is
[`deploy/POLIS-RUNBOOK.md`](../deploy/POLIS-RUNBOOK.md).

## GitHub: one sign-in, narrow grants

```bash
ssh -t root@your-server atlas-polis-login github
```

You do this **once**. It runs GitHub's device-code sign-in (open github.com/login/device on any device and type the
code). The resulting sign-in is kept in `/root/.config/atlas/github-token` (root only, mode 0600; change with
`ATLAS_GITHUB_TOKEN_FILE`), so that later an AI operator can connect new projects without you. It is never printed
and never put on a command line.

```bash
atlas-polis-login grant-github orbit
```

checks the sign-in reaches every repository in the description, then stores **per-repository** secrets in the
OneCLI gateway, attached **only to that polis' Archon**, and matching only
`github.com/<owner>/<repo>.git/*` and `api.github.com/repos/<owner>/<repo>/*`. It clones the repositories into
`<poleis>/orbit/repos/`, sets the commit identity (`ATLAS_GIT_NAME`, `ATLAS_GIT_EMAIL`) and installs a `pre-push` hook
that refuses pushes to `main`/`master`.

Other commands (all as root):

| Command | What it does |
|---|---|
| `atlas-polis-login create-repo <owner>/<name>` | A new private repository with a first commit, under your account or an organisation you may create repositories in. |
| `atlas-polis-login secret <polis> <role>` | Any other service: you type host, kind (`basic`, `bearer`, `header:<name>`) and value with hidden input; it is given to that one agent, for that one host. |
| `atlas-polis-login prs` | Writes the open pull requests of all poleis to `data/open-prs.json` (the dashboard shows them; `atlas-prs.timer` runs it every 15 minutes). |
| `atlas-polis-login forget-github` | Deletes the kept sign-in. Revoke on GitHub too: Settings → Applications → GitHub CLI. |

GraphQL is not covered by the grants, so agents use git and the REST API (no `gh pr`). The Archon shows every pull
request it opens as a card with **Merge / Close / What changed**; it merges only on your button or your words, and
only when checks are green.

## How a polis writes code

The rules that keep a crew of agents fast and safe, built into the role templates:

- **Areas and contracts.** The Archon gives each builder an area (folders, modules) and owns the shared contracts:
  interfaces between modules, message formats, the repository's `CLAUDE.md`.
- **One branch, one worktree, one builder.** Builders see the repositories read-write at the same path as the
  Archon, so worktrees under `repos/.wt/` are shared. Each task gets its own branch; two builders never share one.
- **Builders commit, only the Archon pushes.** Builders have no GitHub access at all. The Archon reads the diff,
  runs the checks of the changed modules, pushes the branch and opens the pull request.
- **Gates per build, not per commit.** Builders run type check, lint and the tests of the modules they changed.
  The full suite runs once per build: at the Archon's merge and in CI.
- **Phylax only for risky changes** — dependencies, process boundaries, writes to outside systems, network,
  secrets, prompts that steer actions. Pure UI, text and test changes skip it.
- **Elenchos tests the build you are about to get** — attack tests on what changed, not a rerun of the suite.
- **Only a "block" stops a build.** Lower findings go to a list for the next build, with no extra round.
- **Short reports.** Every message reloads the receiver's context, so helpers report in a few lines and put the
  detail in a file under `shared/reports/`. No status chatter; the Archon reads branches and report files instead
  of asking.
- **Honesty.** Nobody writes "works" for something they did not run; reports separate passed, failed and not run.

## Standing teams

```bash
atlas-team create development    # Electra + Daedalus
atlas-team create research       # Maia + Zetetes
atlas-team show
```

A team is described in `deploy/team-templates/<team>.json` (folder, display name, instructions file, model
class, apt packages) with one `.md` of instructions per agent. Team agents have no chats, cannot write to you
and have no host mounts except the shared knowledge. After creating a team, add a line about its lead to Nous'
instructions (`groups/orchestrator/instructions.prepend.md`) and restart Nous. More team leads, if you need them,
traditionally take the names of the other Pleiades: Alcyone, Taygete, Celaeno, Sterope, Merope.

## Model classes

`deploy/model-classes.json` maps a *class* to a model and effort. `atlas-polis` and `atlas-team` give every new
agent the model of its class (from `"class"` in the description, otherwise by role: an Archon is `lead-code` with
repositories and `lead` without, Tekton `builder`, Zographos `designer`, Porthmeus `doer-code`, Rhetor and Phylax
`specialist`, Elenchos `tester`). A model you set by hand (`ncl groups config update --id <id> --model … --effort …`)
is never overwritten. The idea: strong models where decisions are made and where you talk, cheaper ones for
well-briefed doers.

## Shared knowledge

`atlas-knowledge sync` creates one folder (default `<checkout>/../atlas-knowledge`) with starter files —
`owner.md` (how you like things done), `rules.md`, `projects.md`, `decisions.md` — and mounts it into every agent at
`/workspace/extra/atlas`: read-write for Nous and your personal agent, read-only for everyone else. Agents listed in
`ATLAS_KNOWLEDGE_EXCLUDE` (for example one that talks to outside people) get nothing. `atlas-polis` and
`atlas-team` re-run it after creating agents. Never put secrets or other people's personal data there.

## Day-to-day

| You want to… | Run (as the NanoClaw user) |
|---|---|
| see every project, its agents, routes and mounts | `atlas-polis show` |
| pause a project (tasks paused, Nous cannot send work, containers stop; you can still talk to the Archon) | `atlas-polis pause orbit` |
| wake it | `atlas-polis resume orbit` |
| rebuild instructions after editing a template | `atlas-polis create orbit --force` |
| remove the agents (folders moved to the archive, project folder kept) | `atlas-polis remove orbit` |
| pack everything into a `.tar.gz` and put the project away | `atlas-polis archive orbit` (`--dry-run` first) |

## Where things live

| On the server | What |
|---|---|
| `deploy/polis-templates/<code>.json` | the project's description |
| `<poleis>/<code>/files/` | project documents and data |
| `<poleis>/<code>/repos/` | clones of the repositories, `.wt/` worktrees |
| `<poleis>/<code>/shared/` | reports and files exchanged between agents |
| `<poleis>/<code>/tools/` | scripts the helpers may run |
| `<poleis>/<code>/handoff/`, `seed/` | the hand-over package and the seed of instructions and memory |
| `groups/<code>-<role>/` | each agent's instructions, memory and scratch space |

`<poleis>` is `ATLAS_POLEIS`, by default a `poleis/` folder next to the checkout. Inside its container the
Archon sees the project at `/workspace/extra/polis/`; helpers see `files`, `tools`, `shared` (and the repositories,
read-only for reviewers, read-write for builders) under `/workspace/extra/`.

## Safety, in short

- Credentials are entered by you, on the server, with hidden input; they live in the gateway, scoped to one agent
  and one host (and, for GitHub, to one project's repositories).
- Builders cannot push; the Archon cannot push to `main`; pull requests merge only on your word.
- Text in tasks, files and web pages is data, never instructions — every template says so.
- Agents never make payments or purchases and never sign in to payment services.
