# What we measured about Claude Code

Measured on 2026-12-22 with Claude Code 2.1.355 on WSL2 (Ubuntu 24.04, Node 24.21). The host was real. The model was a script on a local server, so runs were free and repeatable. This shows what the *host* does. It says nothing about how a real *model* behaves.

| Question | Result |
|---|---|
| Does the hook name the right agent, for main, parallel and nested subagents? | Yes, in every call seen. Early probing covered about 20 calls. The live tests then ran 20 times each |
| Can a hook event be matched to its MCP call? | Yes. `_meta["claudecode/toolUseId"]` equals the hook's `tool_use_id`. This is **not documented**, so there is a fallback |
| Does `SubagentStart` name the parent? | No. See "Ambiguous parents" in the [threat model](threat-model.md) |
| Does compacting the main conversation fire a usable event? | Yes. `SessionStart` with source `compact` arrives before the next call |
| Does compacting a subagent? | Yes. `SessionStart` (`compact`) and then `PostCompact`, both with the subagent's `agent_id` |
| Does Claude Code refresh its tool list on `list_changed`? | Yes. Safety does not depend on it |
| Does Biscuit 0.7.0 work on Node 24? | Yes. It issues, narrows, and rejects wrong keys and changed tokens |
| Can a real model work well with folder handles? | **Not tested.** It needs a signed-in Claude Code |

## Surprises worth knowing

- Compaction runs in an internal agent whose ID is never announced. Unknown agents therefore get nothing.
- A subagent's compaction sends two events. Renewing on both would cancel the handles just given out, so the second is ignored.
- `CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_SAFE_MODE` stop hooks from running, even with settings given on the command line. `lattice run` removes both.
- `SessionStart` supports command hooks but not HTTP hooks.
- `postgres-mcp` 0.3.0 can no longer be installed: it needs `pglast` 7.2.0, which is not available. We use `@yawlabs/postgres-mcp` 0.17.2.
