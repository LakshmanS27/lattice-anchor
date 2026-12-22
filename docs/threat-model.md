# Threat model

## What we assume

| Trusted | Not trusted |
|---|---|
| You, and your terminal | The model, and any text it reads |
| Claude Code's hook metadata: session, agent and tool-use IDs | Tool names and all arguments |
| The policy file and lattice's state folder | Changes to a server's tools after first use |
| Servers you configure, on first use | |

The goal: an agent that is confused, or steered by hostile text, cannot go outside its scope. Hostile software on your computer is not covered.

## How a call is checked

1. Claude Code's hook reports the agent, tool and arguments. lattice checks them and records the decision.
2. If allowed, that exact call is admitted once, for up to 10 minutes.
3. When the MCP call arrives, it must match the admission. Its scope is checked again, because permissions may have changed.
4. Both the stored scope and a signed Biscuit token must allow it.
5. An error at any step is a refusal. If the log cannot be written, everything is refused.

## Specific defences

| Threat | Defence |
|---|---|
| `..`, absolute paths, links out of a folder | Paths are resolved to their real location and checked against the allowed folders |
| Unicode look-alike names that another program would treat as the same file | Refused when a look-alike exists |
| Changing the policy, or planting one in a subfolder | `lattice.yaml`, `.mcp.json`, `.claude` and `.git` are never writable, at any depth, through links, or under Windows short names |
| Using a parent's or an old handle | A handle works for one agent and one period only |
| Replaying or altering an approved call | Admissions are single-use and tied to the exact arguments |
| **Ambiguous parents** | If several agents may have started a subagent, it gets only what all of them would allow. If none match, it gets nothing |
| SQL injection | No raw SQL. Names are checked, values are sent separately, and queries run read-only |
| Reaching another GitHub repository | Owner and repository come from the handle. Search, fork and cross-repository options are not offered, and names that could redirect a web address are refused |
| A server changing a tool | The tool is blocked until you approve that exact version |
| Hooks switched off | Options and variables that do so are refused or removed. If hooks have not reported within 20 seconds of the tools connecting, or 5 minutes of starting, Claude Code is stopped |
| Another website calling the local port | Loopback only, with host and origin checks, and separate secrets for hooks, tools and admin |

## Known gaps

- **Check-then-open race.** A path could be swapped between lattice's check and the server opening it. This needs another program, or `shell: allow-unsafe`.
- **Forks.** Claude Code does not say which session was forked. A fork gets the current policy, minus anything compaction ever removed for good in this project.
- **New links.** Links inside `.claude` and `.git/hooks` are found when lattice starts. Their targets are protected from then on.
- **Hard links** cannot be told apart from the original file.
- **The first moments.** If something disables hooks in a way we do not detect, built-in tools are not limited until Claude Code is stopped: 20 seconds if the tools connected, otherwise 5 minutes.
- **First use is trusted.** A server that is malicious from the start is not detected.
- **Undocumented ID.** If Claude Code stops sending the tool-use ID, calls are matched by content. Two agents making the same call at once are then logged as `ambiguous`.
- **Text can still leave through allowed tools**, such as a GitHub comment if you allow writing.
- **Deleting the newest log**, or its end, is only noticed with a checkpoint.
- **The names of the main agent's tools** are visible to subagents, although they cannot use them.

## Logs

Logs hold times, agent IDs, tool names, decisions and keyed hashes of arguments. They do not hold arguments, results, paths or credentials. Each record is signed and includes the hash of the one before. Each log also names the logs before it, so a missing one is noticed. If you delete old logs yourself, `lattice verify` will report them as missing.
