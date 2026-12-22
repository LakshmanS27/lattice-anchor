# lattice-anchor

Permissions for coding agents that can only shrink.

**[Website, with a diagram you can try](https://lakshmans27.github.io/lattice-anchor/)**

lattice-anchor is a local broker that runs between Claude Code and its tools. You write a policy file saying what a session may use. Every subagent gets the same or less, never more. When the conversation is compacted, old handles stop working and temporary grants end. Every decision goes into a signed log.

> **Status: 0.1, early.** Tested on Linux (WSL2) with Claude Code 2.1.355. Please read [what it does not protect against](#what-it-does-not-protect-against) before relying on it.

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Policy](#policy)
- [What agents can do](#what-agents-can-do)
- [Commands](#commands)
- [Logs](#logs)
- [When something is blocked](#when-something-is-blocked)
- [What it does not protect against](#what-it-does-not-protect-against)
- [Speed](#speed)
- [Project layout](#project-layout)
- [Development](#development)

## Why

Limits written in a prompt are weak. An agent told "only touch `src/`" can forget that after a long session, or be talked out of it by text in a file. A subagent usually inherits everything its parent has.

lattice-anchor moves those limits out of the prompt and into a separate process. The agent cannot change the policy, and nothing an agent can do makes its permissions larger. Only you can, from your own terminal.

## How it works

`lattice run` starts the broker, then starts Claude Code with two extra settings passed on the command line: **hooks** that report what each agent is about to do, and one **MCP server** (`lattice`) that provides the governed tools. Your Claude settings files are not edited.

```mermaid
flowchart LR
  A[Claude Code<br>main agent and subagents] -- "1. hook: agent, tool, arguments" --> B[lattice broker]
  A -- "2. MCP tool call" --> B
  B -- "3. only if allowed" --> S[Filesystem, Postgres,<br>GitHub or other servers]
  B --> L[(Signed log)]
  P[lattice.yaml] --> B
```

A governed call is checked like this:

1. A hook tells lattice which agent wants to call which tool, with which arguments. lattice checks the call and records the decision.
2. An allowed call is admitted once, for up to 10 minutes.
3. The MCP call that arrives must match that admission. It is checked again, because permissions may have changed in between.
4. Both the stored permissions and a signed [Biscuit](https://www.biscuitsec.org/) token must allow it.
5. Any error along the way refuses the call. If the log cannot be written, everything is refused.

Claude Code's built-in file tools (such as Read, Write, Edit, Glob and Grep) are checked by the hook against the same folder rules.

### Handles

Agents never name a folder, table or repository directly in lattice's tools. Each agent gets a random **handle** for every resource it may use (it starts with `h_`), and asks for its current ones with the `lattice_scope` tool. A handle works for one agent only, and stops working when that agent's permissions change, for example at compaction.

### What happens in a session

| Moment | Result |
|---|---|
| Session starts | The agent sees only the tools in the policy, and gets its handles |
| A subagent starts | It gets its parent's permissions, cut down by the entry for its type. The parent's handles do not work for it |
| An agent uses `lattice_delegate` | The next subagent it starts gets less still |
| Conversation is compacted | That agent's handles are replaced, temporary grants end, and anything listed in `on_compact.drop` is removed for good |
| Subagent or session ends | Its permissions end, along with those of everything it started |
| lattice stops or crashes | Claude Code's tool calls are blocked |

Claude Code does not say which agent started a new subagent. If several could have, the subagent gets only what **all** of them would allow. A subagent that matches no request gets nothing.

## Quick start

You need:

- Linux or WSL (native Windows is not supported)
- Node.js 24 or later
- Claude Code 2.1.295 or later

It is not on npm yet, so build it from source:

```sh
git clone https://github.com/LakshmanS27/lattice-anchor.git
cd lattice-anchor
npm ci && npm run build && npm link
```

Then, in your own project:

```sh
lattice init      # creates lattice.yaml: read-only access to this folder
lattice doctor    # checks the setup and lists what is not protected
lattice run       # starts Claude Code with the policy enforced
```

- Options after `--` go to Claude Code: `lattice run -- --model opus`.
- `--settings`, `--mcp-config`, `--setting-sources`, `--bare` and `--safe-mode` are refused, because they would replace the settings that enforce the policy.
- If Claude Code asks you to sign in or answer a first-run question, do it within five minutes or run `lattice run` again.
- Set `LATTICE_CLAUDE` if `claude` is not on your `PATH`.
- **Starting `claude` directly skips lattice completely.**

## Policy

`lattice.yaml` lives at the root of your project. `session` is the most anything in the project can ever have. `agents` narrows that for each type of subagent.

```yaml
version: 1
shell: deny                 # deny | allow-unsafe
web: deny                   # deny | allow
session:
  ttl: 8h
  filesystem:
    roots:
      src:  { path: ./src, access: read-write }
      docs: { path: ./docs, access: read }
  postgres: { tables: [public.orders], max_rows: 100 }
agents:
  reviewer: { filesystem: { access: read } }   # reads src and docs, no database
  writer:   { filesystem: { roots: [src] } }   # reads and writes src only
  "*": none                                    # every other type gets nothing
on_compact:
  drop: []                  # for example ["postgres.*"] or ["filesystem.write_file"]
```

| Setting | Meaning | Default |
|---|---|---|
| `shell` | Whether shell commands are allowed. `allow-unsafe` lets agents bypass every limit | `deny` |
| `web` | Whether Claude Code's web fetch and search are allowed | `deny` |
| `session.ttl` | How long permissions last, such as `30m` or `8h` | `8h` |
| `session.filesystem.roots` | Named folders. `access` is `read`, `read-write`, or `full` (which adds deleting, without asking) | none |
| `session.postgres` | Tables written as `schema.table`, and `max_rows` per query (1 to 10,000) | none; `max_rows` 100 |
| `session.github` | `repos` written as `owner/repo`, and `access` `read` or `read-write` | none; `read` |
| `session.custom` | Tools from other MCP servers | none |
| `agents.<type>` | `none`, `inherit`, or limits per resource. **A resource you leave out is not given.** `"*"` covers types not listed | nothing |
| `on_compact.drop` | Tools to remove for good at compaction | `[]` |
| `servers` | How to start a custom server, or a replacement for a built-in one | built in |

Anything not listed is denied. Unknown settings and spelling mistakes are errors, reported with the line number.

More examples:

- [examples/files-only.yaml](examples/files-only.yaml)
- [examples/files-and-database.yaml](examples/files-and-database.yaml)
- [examples/custom-server.yaml](examples/custom-server.yaml)

## What agents can do

Tools appear to Claude Code as `mcp__lattice__<server>_<tool>`, and only the permitted ones are listed.

### Files

Included. Agents can read, list and search in any allowed folder. `read-write` folders also allow creating, editing, copying and moving. Only `full` folders allow deleting. Paths are relative to a folder handle: absolute paths, `..` and links that lead outside are refused.

`lattice.yaml`, `.mcp.json`, `.claude` and `.git` are never writable, at any depth.

### Postgres

Set `DATABASE_URL` to a role that can only read the tables you allow. Agents get `describe` and `select`. They choose a table, columns, filters, ordering and a row limit, and never write SQL. Queries run read-only. By default lattice starts [`@yawlabs/postgres-mcp`](https://www.npmjs.com/package/@yawlabs/postgres-mcp) 0.17.2 with `npx`.

### GitHub

Install [github-mcp-server](https://github.com/github/github-mcp-server) and set `GITHUB_PERSONAL_ACCESS_TOKEN` to a token limited to the repositories you allow. Agents get only tools that act on one named repository, so there is no search or fork.

**Not yet tested against live GitHub.**

### Other MCP servers

List each allowed tool under `session.custom`, and say how to start the server under `servers`. Arguments can be limited:

| Limit | Meaning |
|---|---|
| `{ one_of: [a, b] }` | Only these values |
| `{ fixed: WEB }` | Always this value |
| `{ min: 1, max: 50 }` | A whole number in this range |
| `hidden` | The argument cannot be sent |

```yaml
session:
  custom:
    tickets:
      tools:
        get_ticket: allow
        search_tickets:
          project: { fixed: WEB }
          limit: { min: 1, max: 50 }
          include_private: hidden
servers:
  tickets:
    command: npx
    args: ["-y", "example-tickets-mcp@1.2.3"]   # a made-up server
    env: { TICKETS_TOKEN: $TICKETS_TOKEN }
```

lattice remembers each tool as first seen. If a server later adds or changes a tool, it stays blocked until you accept it with `lattice approve-tools`.

Credentials written as `$NAME` under `env` are read by lattice and removed from Claude Code's environment.

## Commands

Run these from inside your project.

| Command | Use |
|---|---|
| `lattice init` | Create a starter `lattice.yaml` |
| `lattice run [-- options]` | Start Claude Code with the policy enforced |
| `lattice doctor` | Check the setup and list what is not protected |
| `lattice status` | Show running agents and what each can use |
| `lattice grant` | Give the main agent more for a while |
| `lattice approve-tools [--yes]` | Show tools a server changed, and accept them with `--yes` |
| `lattice verify [--checkpoint file]` | Check the logs for edits, gaps and missing files |
| `lattice checkpoint` | Print a signed checkpoint of the newest log |
| `lattice serve` | Run the broker alone |
| `lattice stdio --agent <name>` | Connect another MCP client, using that `agents` entry |

`status`, `grant`, `approve-tools` and `stdio` need a session already running through `run` or `serve`.

### Giving more for a while

```sh
lattice grant --root ./config:read --minutes 15
lattice grant --table public.items
lattice grant --repo my-org/my-repo          # read only
```

A grant lasts 30 minutes unless you say otherwise (up to 1440), and also ends when the conversation is compacted.

## Logs

lattice writes one log per broker run, under `~/.local/state/lattice-anchor/` (or `$XDG_STATE_HOME/lattice-anchor/`). Logs hold times, agent IDs, tool names, decisions and keyed hashes of arguments. They do not hold arguments, results, paths or credentials.

Each record is signed and includes the hash of the one before, so the log is tamper-evident, not tamper-proof. To detect a log that was cut off or deleted, keep a checkpoint somewhere else:

```sh
lattice checkpoint > ~/elsewhere/lattice-checkpoint.json
lattice verify --checkpoint ~/elsewhere/lattice-checkpoint.json
```

## When something is blocked

The agent sees `Blocked by lattice (reason): message`. Common reasons:

| Reason | What to do |
|---|---|
| `unknown_handle` or `epoch_ended` | Permissions changed. The agent should call `lattice_scope` for new handles |
| `tool_not_granted` or `argument_out_of_scope` | It is outside the policy. Edit `lattice.yaml` and restart, or use `lattice grant` |
| `shell_denied` or `web_denied` | Off by default. See `shell` and `web` |
| `ungoverned_tool` | lattice does not cover that tool, so it is blocked |
| `tool_quarantined` | A server changed a tool. Review it with `lattice approve-tools` |
| `protected_path` | Agents cannot use that location |
| `broker_halted` | The log could not be written. Fix that and start again |

## What it does not protect against

- **Shell commands**, if you set `shell: allow-unsafe`. They can bypass everything here. They are off by default, which also means the agent cannot run your tests or git.
- **Other programs running as your user.** They can read lattice's keys and change its files.
- **Misuse of something you allowed.** An agent that can write to `src/` can write bad code there. Reading a folder includes any secrets in it, such as a `.env` file.
- **Hard links, and files swapped at the exact moment they are opened.**
- **A server that is malicious from the first time it is seen.**
- **A cut-off or deleted newest log**, unless you kept a checkpoint.

Also not supported: subagents in a separate git worktree. Details are in the [threat model](docs/threat-model.md).

## Speed

On one WSL2 machine, 1,000 small file reads took 8.4 ms each through lattice (median) and 2.4 ms directly. At the 95th percentile lattice added about 11 ms, plus about 9 ms for the hook. Run `npm run bench` to measure yours.

## Project layout

| Path | Contents |
|---|---|
| `src/cli/` | The `lattice` command |
| `src/policy/` | Reading and checking `lattice.yaml` |
| `src/proxy/` | The broker, its local HTTP server and the connections to other servers |
| `src/host-claude/` | Claude Code hooks and launch settings |
| `src/epoch/` | Which agent holds which permissions, and when they end |
| `src/scope/` | The rules for comparing and narrowing permissions |
| `src/token/` | Biscuit tokens |
| `src/adapters/` | Files, Postgres, GitHub and custom servers |
| `src/receipts/` | The signed log |
| `test/` | `unit`, `property`, `contract`, `attack` and `live` tests |
| `bench/` | The latency benchmark |
| `examples/` | Example policies |
| `docs/` | Threat model and early findings |
| `site/` | The website |

## Development

```sh
npm run lint
npm run typecheck
npm test             # builds, then runs unit, property, contract and attack tests
npm run test:live    # real Claude Code with a scripted model, no account needed
```

The live tests need `LATTICE_CLAUDE=/path/to/claude`. The Postgres tests start their own temporary database and are skipped if Postgres is not installed.

Background: [plan](PLAN.md), [early findings](docs/m0-findings.md).

## Licence

[Apache-2.0](LICENSE)
