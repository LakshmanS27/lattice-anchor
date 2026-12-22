# lattice-anchor

Permissions for coding agents that can only shrink.

**[Website, with a diagram you can try](https://lakshmans27.github.io/lattice-anchor/)**

lattice-anchor runs between Claude Code and its tools. You write down what the session may use. Every subagent gets the same or less, and never more. When the conversation is compacted, old access codes stop working and temporary extras end. Every decision goes into a signed log.

> **Status: 0.1, early.** Tested on Linux (WSL2) with Claude Code 2.1.355. Please read [what it does not protect against](#what-it-does-not-protect-against) before relying on it.

## Why

An agent told "only touch `src/`" can forget that after a long session, or be talked out of it by text in a file. A subagent usually inherits everything its parent has. lattice-anchor moves those limits out of the prompt and into a process the agent does not control.

## Quick start

You need Linux or WSL, Node.js 24 or later, and Claude Code 2.1.295 or later. It is not on npm yet, so build it from source:

```sh
git clone https://github.com/LakshmanS27/lattice-anchor.git
cd lattice-anchor
npm ci && npm run build && npm link
```

Then, in your own project:

```sh
lattice init      # creates lattice.yaml, read-only to begin with
lattice doctor    # checks the setup and lists what is not protected
lattice run       # starts Claude Code with the policy enforced
```

Options after `--` go to Claude Code: `lattice run -- --model opus`. Your Claude settings files are never edited. If Claude Code asks you to sign in for the first time, do that within five minutes or run it again. Starting `claude` directly skips lattice completely.

## Policy

```yaml
version: 1
shell: deny                 # deny | allow-unsafe
web: deny                   # deny | allow
session:                    # the most anything in this project can ever have
  ttl: 8h
  filesystem:
    roots:
      src:  { path: ./src, access: read-write }   # read | read-write | full (adds delete, without asking)
      docs: { path: ./docs, access: read }
  postgres: { tables: [public.orders], max_rows: 100 }
agents:                     # further limits by subagent type
  reviewer: { filesystem: { access: read } }
  writer:   { filesystem: { roots: [src] } }
  "*": none                 # every other type gets nothing
on_compact:
  drop: []                  # permissions to remove for good at compaction
```

Anything not listed is denied. Spelling mistakes are errors, with the line number. More in [examples/](examples/).

## What happens in a session

| Moment | Result |
|---|---|
| Session starts | The agent sees only the tools in the policy, and gets a random handle for each folder, table or repository |
| A subagent starts | It gets its parent's permissions, cut down by its type's entry. The parent's handles do not work for it |
| Conversation is compacted | That agent's handles are replaced and temporary grants end |
| Subagent or session ends | Its permissions end, along with those of everything it started |
| lattice stops or crashes | Claude Code's tool calls are blocked |

An agent can give its next subagent even less with the `lattice_delegate` tool. Only you can give more, from your own terminal:

```sh
lattice grant --root ./config:read --minutes 15
```

## Commands

| Command | Use |
|---|---|
| `lattice status` | Running agents and what each can use |
| `lattice grant` | Give the main agent more for a while |
| `lattice approve-tools` | Review tools a server changed. They stay blocked until you accept them |
| `lattice verify` | Check the logs for edits, gaps and missing files |
| `lattice checkpoint` | Print a signed checkpoint. Keep it elsewhere to detect a cut-off log |
| `lattice serve`, `lattice stdio --agent <name>` | Use the same policy from another MCP client |

## Servers

- **Files:** included. Claude Code's own Read, Write, Edit, Glob and Grep follow the same rules.
- **Postgres:** set `DATABASE_URL` to a role that can only read what you allow. Agents choose a table, columns and filters. They never write SQL.
- **GitHub:** install [github-mcp-server](https://github.com/github/github-mcp-server) and set `GITHUB_PERSONAL_ACCESS_TOKEN` to a token limited to the repositories you allow. Agents get only tools that work on one named repository. **Not yet tested against live GitHub.**
- **Others:** list their tools under `session.custom`. See [examples/custom-server.yaml](examples/custom-server.yaml).

Credentials stay with lattice and are removed from Claude Code's environment.

## What it does not protect against

- **Shell commands**, if you set `shell: allow-unsafe`. They can bypass everything here. They are off by default, which also means the agent cannot run your tests or git.
- **Other programs running as your user.** They can read lattice's keys and change its files.
- **Misuse of something you allowed.** An agent that can write to `src/` can write bad code there. Reading a folder includes any secrets in it.
- **Hard links, and files swapped at the exact moment they are opened.**
- **A cut-off or deleted newest log**, unless you kept a checkpoint. The log shows tampering. It cannot prevent it.

Details are in the [threat model](docs/threat-model.md).

## Speed

On one WSL2 machine, 1,000 small file reads took 8.4 ms each through lattice (median) and 2.4 ms directly. At the 95th percentile lattice added about 11 ms, plus about 9 ms for the hook. Run `npm run bench` to measure yours.

## Development

```sh
npm run lint
npm test             # unit, property, contract and attack tests
npm run test:live    # real Claude Code with a scripted model, no account needed
```

The live tests need `LATTICE_CLAUDE=/path/to/claude`. The Postgres tests start their own temporary database and are skipped if Postgres is not installed.

Background: [plan](PLAN.md), [early findings](docs/m0-findings.md).

## Licence

Apache-2.0
