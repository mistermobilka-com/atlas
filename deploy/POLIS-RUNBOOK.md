# Adding a project (polis) to Atlas — runbook for an AI

Adding a project is a job an AI operator (for example Claude Code on the server) can do end to end with this
runbook; the owner only enters credentials. A polis is a long-lived project with its own agents (an Archon and
optional helpers), folder and memory; the concepts are in `docs/TEAMS.md`. A normal addition takes a few minutes;
most of it is the silent check at the end.

## Before you start

- The OneCLI gateway is installed (`/add-onecli`), the orchestrator agent exists, and `/etc/atlas/atlas.env` sets at
  least `ATLAS_REPO`, `ATLAS_PARENT` and `ATLAS_OWNER_AGENT` (see `deploy/atlas.env.example`).
- You never type, read, print or copy a credential. The owner enters every one with `atlas-polis-login …` in their
  own terminal. The kept GitHub sign-in (`/root/.config/atlas/github-token` by default) is read only by
  `atlas-polis-login`: do not open it, `cat` it or copy it.
- Never put an agent of a polis on an API key unless the owner asks: agents run on the subscription.
- "As the NanoClaw user" below means: `sudo -u <ATLAS_USER> -i <command>` (or `runuser -u <ATLAS_USER> -- …` with
  that user's `HOME` and `XDG_RUNTIME_DIR`).

## Two ways in

| The project… | Do |
|---|---|
| …already lives somewhere with its own notes, memory or instructions (another Claude session, a repo with a `CLAUDE.md`) | The hand-over archive, steps 1–2 below |
| …is new, or the owner just describes it | Write `deploy/polis-templates/<code>.json` by hand from `example.json`, check it with `atlas-polis render <code>`, then `atlas-polis create <code>` as the NanoClaw user; for repositories `atlas-polis-login grant-github <code>` as root; then `atlas-polis register` and `atlas-polis probe <code>`. Put the project's own instructions for the Archon in `<poleis>/<code>/seed/archon.md` before `create` (or run `create --force` after). |

A new repository for a new project: `atlas-polis-login create-repo <owner>/<name>` as root (a private repository
with a first commit; `<owner>` may be the signed-in account or an organisation it may create repositories in).

## 1. The archive

The owner pastes `deploy/polis-handoff-prompt.md` into the project's own Claude session (Claude Code or a
claude.ai project). It produces `atlas-handoff-<code>.zip`. Copy it to the server.

Before importing, open `POLIS.md` and read the descriptor (the ```` ```atlas-polis ```` block). Check that the code
is short and new, the title is right, the repositories are the owner's, and `personal_data` says what the owner
told you.

## 2. One command

```
atlas-polis import /path/to/atlas-handoff-<code>.zip
```

As root. It unpacks into a quarantine folder and refuses unsafe archives (absolute paths, `..`, links, size
limits). It stops on anything that looks like a credential: nothing is created then. It writes
`polis-templates/<code>.json`, lays the files out under `<poleis>/<code>/`, creates the agents, gives the Archon the
GitHub repositories (from the kept sign-in), adds the polis to the list in the instructions of the orchestrator and
of the owner's agent, and runs a silent check (`probe`). It ends with the time of every step.

It stops when:

| Message | What to do |
|---|---|
| `STOPPED: … looks like credentials` | Tell the owner which files and lines, without values; the project sends a new archive. If you are sure a line is harmless (a placeholder, code that asks for a password), repeat with `--accept "<file>:<line>"`. Never accept a real credential. |
| `the helper role "<x>" has no template` | A new role. See "A new role" below, then run the import again. |
| `… exists and differs; run again with --force` | A second archive for the same project. With `--force` the description, seed and hand-over are replaced and the agents' instructions are rebuilt; their memory and `files/` keep what is there and only gain what is new. |
| `GitHub: no stored sign-in` | The owner runs `atlas-polis-login github` once (below). Then run `atlas-polis-login grant-github <code>`. |
| `mounts … were stored read-only` | This NanoClaw build lacks `ncl groups config add-mount --rw`; see `docs/TEAMS.md`, "Requirements". |
| `probe: FAILED` | Read what the probe printed. Usual causes: a helper did not answer in time (run `atlas-polis probe <code>` again as the NanoClaw user), a mount missing (`atlas-polis show`). |

## 3. Keep the description

The only file inside the checkout that import writes is `deploy/polis-templates/<code>.json`. Commit it to your
own (private) fork if you keep one; never publish a description that names private repositories or services you
do not want known.

## 4. Tell the owner

- That the project is in Atlas and how long it took (the timings line).
- How to talk to it: directly (`/agent <code>` where the install has that command), or through the orchestrator.
- What the owner still has to enter, with the exact commands, each in its own code block:
  - for each service in the descriptor: `ssh -t root@<server> atlas-polis-login secret <code> <role>`;
  - only if there was no kept GitHub sign-in: `ssh -t root@<server> atlas-polis-login github`.
- What was not checked: the Archon's first real task, the services not entered yet.

## Other operations

| Task | Command (as the NanoClaw user unless marked) |
|---|---|
| What exists | `atlas-polis show` |
| Check a description and the templates, touching nothing | `atlas-polis render <code> --out /tmp/render` |
| Silent check again | `atlas-polis probe <code>` |
| Rebuild instructions after a template change | `atlas-polis create <code> --force` |
| Lists in the orchestrator and the owner's agent | `atlas-polis register` (import, pause, resume and remove do it themselves) |
| Put a project to sleep / wake it | `atlas-polis pause <code>` / `atlas-polis resume <code>` |
| Remove a polis | `atlas-polis remove <code>`; then delete `polis-templates/<code>.json` and run `atlas-polis register`. The project folder stays; delete it only on the owner's word. `atlas-polis archive <code>` packs everything first. |
| Repositories again (root) | `atlas-polis-login grant-github <code>` |
| A helper for an existing polis | Add it to `polis-templates/<code>.json` (copy the shape from `example.json`, and add a `memory:<role>` mount to the Archon), put its project instructions in `<poleis>/<code>/seed/<role>.md`, run `atlas-polis create <code>` and `atlas-polis probe <code>`. |
| Open pull requests of all poleis (root) | `atlas-polis-login prs` (or `atlas-prs.timer`) → `data/open-prs.json` |

## A new role

A role is shared by every polis and has a Greek name (one name per role, never a personal name per project). To
add one:

1. Pick a short Greek word that says what the role does (the tester is Elenchos, "examination").
2. Copy the closest template — `polis-templates/elenchos.md` for a role that only reads, `tekton.md` for one that
   writes code — to `polis-templates/<role>.md` and change who it is and what it may touch. Keep the sections about
   whom it talks to (with the `<!-- if peers -->` / `<!-- if nopeers -->` parts), the credential rules and the rules
   list.
3. If it writes code, add it to `WRITING_ROLES` in `atlas-polis`; give it a default class in `ROLE_CLASS`.
4. Add it to the list of standing roles in `polis-templates/archon.md` and in `polis-handoff-prompt.md`.
5. Check with `atlas-polis render` on a description that uses it.
