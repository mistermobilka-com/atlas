Task: prepare the move of this project to my server. There it will live as a separate project (a polis) in Atlas, my system of AI agents. The result is one archive that I will hand to the AI on the server. Change nothing in the project itself, commit nothing and push nothing.

## Where the project is moving

- The project is run by a lead agent, the Archon. It talks to me directly in my chat with the Atlas bot, does the main work and manages the project's helpers.
- Helpers are optional. Ready-made roles: `elenchos`, the tester (checks code and scenarios, changes nothing, reports to the Archon); `tekton`, the application builder; `porthmeus`, the integration builder (extensions, bridges, API clients, plugins); `zographos`, the designer; `rhetor`, prompts, documentation and evaluations; `phylax`, the security reviewer. Builders (tekton, porthmeus, zographos, rhetor) write code on branches; only the Archon pushes. If the project needs another role, propose it: a Latin-script name from the ancient Greek word that describes it, and one line on what it is for.
- Agents have no personal names: "Archon of the <title> project".
- All agents work in Linux containers (Debian): Node, git, Chromium; Python 3 on request. They have no access to my computer, browser, mail or accounts.
- Agents do not see passwords, tokens or keys. If an agent needs to sign in to a service, I enter the sign-in on the server myself, and the system puts it into the requests to that service.

Paths inside the container (write the instructions for them straight away):

| Path | What is there | Archon | Helper |
|---|---|---|---|
| `/workspace/agent/memory/` | the agent's memory | its own | its own |
| `/workspace/extra/polis/files/` | project files from the archive | read and write | `/workspace/extra/files/`, read |
| `/workspace/extra/polis/repos/<repository>/` | clones of the GitHub repositories | read and write | builders: the same path, read and write; others: `/workspace/extra/repos/`, read |
| `/workspace/extra/polis/shared/` | reports and file exchange | write | `/workspace/extra/shared/`, write |
| `/workspace/extra/polis/tools/` | helper scripts | write | `/workspace/extra/tools/`, read |
| `/workspace/extra/polis/handoff/` | this whole package | read | — |

## What to put together

A folder `atlas-handoff/` outside the working copy of the repository (if there is one) and, from it, an archive `atlas-handoff-<code>.zip`. The code is lowercase Latin letters, digits and hyphens, 2 to 20 characters, for example `orbit`. Write everything in English: the agents' files, `POLIS.md` and the final report. Write only what you see in the project: in its files, instructions, memory, code and history. What you do not know, write as "unknown".

1. **`POLIS.md`** — the passport: what the project is and who it is for; the current state; open tasks by priority; what counts as "done"; the decisions made and why. At the end, a section `## Descriptor` with one code block ` ```atlas-polis `, holding strict JSON:

   ```
   {
     "code": "orbit",
     "title": "Orbit CRM",
     "summary": "one line: what the project is",
     "repos": ["owner/name"],
     "archon_apt": ["python3"],
     "helpers": [{"role": "elenchos", "why": "what it is needed for", "apt": []}],
     "peers": true,
     "services": [{"host": "api.example.com", "for": "archon", "why": "what the sign-in is for", "kind": "bearer"}],
     "personal_data": false
   }
   ```

   - `repos` — the GitHub repositories the agents will clone and change. No repositories: `[]`.
   - `archon_apt` and `apt` — Debian packages beyond the base set. None needed: `[]`.
   - `helpers` — the helper roles. None needed: `[]`.
   - `peers` — `true` if helpers may talk to each other directly (useful with two or more helpers), `false` if everything goes through the Archon.
   - `services` — external services where an agent needs to sign in. `for` is the role that needs it. `kind`: `basic` (login and password), `bearer` (token) or `header:<header name>`. None: `[]`.
   - `personal_data` — `true` if the archive holds my personal data (documents, contacts, records about me).

2. **`ENVIRONMENT.md`** — what the project is built, run and checked with. Exact commands, versions, environment variables (names only). If there is none of this, describe which files you work with and how.

3. **`ACCESS.md`** — which accesses are needed, without values: services, roles, where the sign-in data is kept now. What an agent must never do.

4. **`agents/archon/instructions.md`** — the lead agent's standing instructions, no more than 150 lines:
   - what the project is, in three paragraphs;
   - how to work with files and commands at the paths above;
   - the project's rules;
   - how to talk to me;
   - what to check before calling a task done;
   - what never to do.

   Do not write about Atlas, chats or GitHub access: the system adds that.

5. **`agents/archon/memory/`** — the project's knowledge as separate files, each up to 200 lines. `index.md` is the table of contents, one line per file; the rest by meaning: structure, decisions, tasks, pitfalls, glossary. Also put here the content of this project's memory and instructions, if there are any.

6. **`agents/<role>/instructions.md` and `agents/<role>/memory/`** — for each helper from `helpers`, in the same form: what its part of the project is and how to do it well.

7. **`files/`** — project files that are not in git and without which the work cannot go on:
   - documents, spreadsheets, notes, the project's knowledge files, data;
   - if there is no repository, all the project's working files;
   - keep the folder structure.

8. **`UNTRACKED.md`** — a table: path in `files/`, what it is, where it was taken from. As a separate list: what important things were left out and why.

## What must not go into the archive

- Passwords, codes, tokens, API keys, cookies, session files, `.env` — neither the values nor a screenshot of them. Only the names and where they are kept.
- Other people's confidential data: my employer's, clients', colleagues'. Replace it with made-up data or list it as excluded.
- My personal data is allowed if `personal_data` = `true`.
- `node_modules`, builds, caches, `.git`.

## Show at the end

- the archive tree with sizes, and the size of the archive;
- the result of a search over the whole archive for `password`, `passwd`, `token`, `secret`, `api_key`, `apikey`, `cookie`, `bearer`, `private key`, `ssh-` — it must be empty, or every match explained;
- the list of places where you wrote "unknown" or are not sure;
- a link to download the archive.
