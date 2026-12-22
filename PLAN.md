# lattice-anchor: V1 spec and implementation plan

Status: **approved and built as 0.1.0** on 2026-12-22. The text below is the approved plan. Where the build differs, this list is right:

- **Platform:** Linux and WSL only, by the owner's request. Native Windows is not supported, so Windows path rules (short names, junctions, alternate streams) were not built.
- **Identity:** Claude Code sends the same tool-use ID to the hook and to the MCP server, so calls are matched exactly. Argument matching is only the fallback.
- **`hidden`:** combining `hidden` with any other limit on the same parameter gives nothing, not "hidden wins". The latter could permit a call that one side refused.
- **`lattice run`:** settings are passed to Claude Code on the command line. No Claude settings file is edited, so `init` only creates `lattice.yaml`.
- **Dedicated connection per subagent:** not built. Subagents see the main agent's tool list, and each call is checked against their own scope. Other MCP hosts get one credential per agent through `lattice stdio`.
- **`on_compact.revoke_handles`:** removed. Handles always end at compaction.
- **Postgres server:** `@yawlabs/postgres-mcp` 0.17.2. The first choice, `postgres-mcp` 0.3.0, could not be installed because a package it needs is no longer available.
- **Not done:** the usability test with a real model (M0), a live call to GitHub (M4), the recorded demo (M5), and showing it to five target users.

Results are in [docs/m0-findings.md](docs/m0-findings.md) and [docs/threat-model.md](docs/threat-model.md).

## 1. Summary

lattice-anchor is a local broker that sits between a coding agent and its MCP servers. It decides what each agent may do, shows it only those tools, and gives it short-lived handles instead of raw paths, tables and repositories. A subagent's permissions can only be equal to or smaller than its parent's. Every decision leaves a signed record.

**Recommendation: build it, but narrower than the brief, and start with a short proof stage (M0) that can stop the project.** The brief's novelty score of 9/10 does not survive research. I would put it at 5–6. Attenuated tokens in an MCP proxy already exist. What I did not find elsewhere is the link to the agent's *lifecycle*: compaction, subagent start, and handles that die with them.

### Decisions I need from you

| # | Decision | My recommendation |
|---|---|---|
| D1 | Language | **TypeScript.** Same MCP SDK family Claude Code uses, and quicker to iterate. The closest rivals are Rust. |
| D2 | What to do about the agent's built-in shell, which bypasses any MCP proxy | **Block it by default**, with an explicit `shell: allow-unsafe` opt-out that is reported loudly. |
| D3 | First host | **Claude Code only** for lifecycle features. Other MCP hosts get a simpler one-credential-per-agent mode. |
| D4 | Installs on this PC | Node.js 24 LTS and the Claude Code CLI. Docker Desktop is installed but must be running for the Postgres and GitHub tests. |
| D5 | Licence and name | Apache-2.0. `lattice-anchor` was not on the npm registry when I checked. |

## 2. What research changed

| Brief said | What I found | Effect on the plan |
|---|---|---|
| Novel combination (9/10) | [TokenCrumb](https://github.com/vado-innovation-tech/tokencrumb-mcp-proxy) already has Biscuit attenuation, a `tools/list` filtered by grant, and a signed hash-chained audit log. [capmas](https://arxiv.org/html/2609.06500) delegates shrinking Macaroons through an MCP proxy. [cortex9](https://github.com/federiconbaez/cortex9-attenuable-mcp) checks Biscuits against call arguments. | Compete on lifecycle binding, handles, schema projection and Windows support. TokenCrumb's page says it does not support Windows. |
| Recompile `tools/list` when context changes | The [current MCP spec](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) says the list must not vary per connection or as a side effect of other requests. It **may** vary by the authorization presented. | Tie the tool list to a credential, not to a connection. |
| Clients may ignore `list_changed` | [Claude Code documents support](https://code.claude.com/docs/en/mcp), but it can keep an old list if its notification stream closes, and users have reported failures. | Never rely on refresh for safety. Enforcement is always at `tools/call`. |
| The proxy knows when a subagent is calling | A subagent that names a server shares its parent's connection. I found no documented agent identity in the MCP request. [Claude Code hooks](https://code.claude.com/docs/en/hooks) do carry `agent_id`. | Hooks become a required part of the design (section 4.2). **This is the riskiest assumption**, ahead of list caching. |
| Out-of-scope input is "syntactically unrepresentable" | A tool schema guides the model. It does not stop a client sending something else. | We claim: hidden from the schema **and** rejected at call time. |
| "Tamper-proof" receipts | Software on a machine the agent's user controls cannot promise that. | We claim **tamper-evident**, with stated limits. |
| Log hashes, not payloads | A plain hash of a short path or table name can be guessed. | Use keyed hashes (HMAC) with a key kept out of the log. |
| Test on the Postgres and GitHub reference servers | Both npm packages are marked archived and unmaintained. The filesystem server is active and needs Node 24 or later. | Use GitHub's own server and a maintained Postgres server, both pinned in M0. |

**Demand is unproven.** The three open-source rivals show 0–1 GitHub stars. That may mean the market is early, or that few people want this. M0 therefore also tests whether the tool is pleasant to use, not only whether it works.

## 3. Scope

**User:** a developer running a coding agent for long sessions with subagents, who wants limits that hold after the agent forgets its instructions.

**The three moments V1 must get right**

1. Start a session limited to `src/` and two database tables. Nothing else is visible or callable.
2. Spawn a reviewer subagent. It gets read-only access, and cannot use the parent's handles even if they are pasted into its prompt.
3. The conversation compacts. Old handles stop working, temporary grants end, and the agent is told its current limits again.

### What it protects against, and what it does not

| Protects against | Does not protect against |
|---|---|
| An agent forgetting or misreading its limits | Malicious software running as the same Windows user |
| Prompt injection steering the agent to an out-of-scope tool or resource | Misuse of something that **is** in scope |
| A subagent inheriting too much | An agent with an unrestricted shell. It could edit the policy or read the keys |
| An upstream server silently adding or changing tools | A malicious upstream server that lies about what it did |

With `shell: allow-unsafe`, lattice-anchor is a guardrail, not a security boundary. `lattice doctor` and the README will say so.

### Out of scope for V1

- Hosted or team service, dashboard, and single sign-on.
- Merkle inclusion proofs. A signed hash chain covers V1's needs.
- Rewriting or redacting tool **results**.
- MCP prompts, resources and tasks. They are refused, not passed through.
- Automatically guessing the scope a task needs.
- Subagents running in a separate git worktree. Their paths fall outside the approved roots, so they are denied.
- Parsing arbitrary SQL or shell commands to decide whether they are safe.

## 4. Design

```
 Claude Code ── hooks (who is acting, lifecycle) ──┐
     │                                             ▼
     └── MCP over local HTTP or stdio ──►  lattice broker ──► filesystem
                                            │ policy          ► Postgres
                                            │ epochs, tokens  ► GitHub
                                            │ handles
                                            └ receipts
```

It is one local process, listening on loopback only and requiring a secret on every request. It starts the upstream servers itself, so their credentials never reach the agent.

### 4.1 Scope: one source of truth

Policy compiles to a small typed **scope**: a set of tools, with a constraint on each parameter.

| Constraint | Example | How two combine |
|---|---|---|
| `root` | path is inside `src/` | the deeper folder, or nothing |
| `oneOf` | table is `orders` or `items` | set intersection |
| `range` | `limit` is 1–100 | overlapping range |
| `fixed` | `readonly = true` | must match, or nothing |
| `hidden` | parameter removed and rejected | hidden wins |

Child scope = **parent ∧ agent-type profile ∧ requested scope**. There is no operation that widens a scope. Only a person can, by running `lattice grant` in their own terminal, which starts a new root. Regular expressions are left out on purpose: whether one contains another is hard to decide reliably.

**Change from the brief:** the brief compiles schemas directly from the token's Datalog. General Datalog does not map cleanly to JSON Schema. Instead the typed scope produces both the schema and the Biscuit checks, and each token block commits to the scope's hash. Both the scope check and the Biscuit check must pass.

### 4.2 Knowing which agent is calling

1. Before a tool runs, Claude Code's `PreToolUse` hook sends the broker `agent_id`, the tool and its arguments.
2. The broker checks them against that agent's scope. If allowed, it records a **single-use admission** for that exact call.
3. The MCP call arrives. The broker needs a matching admission, checks scope again, then forwards it.
4. No admission means no call. The hook uses `onFailure: "block"`, so a broker crash also stops calls.

- The hook does not rewrite arguments, because Claude Code's auto mode can reject calls changed by a hook.
- If two agents make the same call at once, both were separately authorised. The receipt marks the attribution as ambiguous.
- Agents that need their own tool list get a generated agent definition with a dedicated MCP connection and credential.

**Finding the parent.** `SubagentStart` gives the child's ID but not its parent's. The broker links it to the parent's earlier `Agent` tool call. If several parents are possible, the child gets the **intersection** of their scopes. If none match, it gets nothing.

**Asking for less.** Before spawning, the parent can call a broker tool, `lattice_delegate`, to give the next subagent a smaller scope. A request for more than the parent has is refused, not trimmed silently.

**Waiting on a person.** A permission prompt can sit between the hook and the call. Admissions therefore expire after 10 minutes, and scope is checked again when the call arrives.

### 4.3 Epochs

An epoch is a period with fixed permissions. Each stores its parent, scope hash, tool-catalogue hash, token and expiry.

| Event | Effect |
|---|---|
| Session start | Root epoch from policy |
| Subagent start | Child epoch, equal or narrower |
| Compaction | New epoch for that agent only. Its old handles are revoked, temporary grants end, and current limits and handles are put back into context. Running subagents keep their own epochs, minus anything the parent just lost |
| Session resume or fork | New epoch, no wider than current policy **and** the session's last epoch. Handles are never reused |
| Subagent resume | Keeps its earlier scope with new handles. It is never recalculated upward |
| Subagent or session end | Epoch and all its descendants are revoked |

**Change from the brief:** compaction does not automatically remove base permissions. The task has not changed, so shrinking every time would eventually strand the agent. Policy can opt in with `on_compact.drop`.

### 4.4 Handles

A handle is a random 128-bit name such as `h_7Qm…`, stored by the broker and valid for one epoch. Handles name **roots**, not every file, so the agent still works with readable relative paths:

```json
{ "root": "h_7QmX2...", "path": "auth/login.ts" }
```

The tool schema stays the same when handles change, which avoids invalidating the prompt cache. An expired handle returns a clear error explaining how to list the current ones.

### 4.5 Adapters

| Server | Agent sees | Kept hidden |
|---|---|---|
| Filesystem | root handle + relative path | absolute paths, out-of-scope tools |
| Postgres | table handle, columns, simple filters, limit | raw SQL |
| GitHub | repository handle + normal fields | owner/repo, and searches that can leave the repository |

- **Postgres:** a restricted database role is required as a second barrier. The broker builds parameterised or strictly quoted SQL from checked identifiers.
- **Filesystem:** Windows needs its own handling for letter case, short names, junctions, network and device paths, and alternate data streams. A small gap remains between checking a path and the upstream opening it. We will document it.
- **Other servers:** tools can be allowed or hidden, with simple constraints. Unknown tools are denied. A tool whose schema changes is blocked until reviewed.

### 4.6 Receipts

Each allow, deny, delegation and revocation appends one record: time, epoch, agent, tool, handle ID, keyed argument hash, decision, reason, previous record's hash and an Ed25519 signature. Allowed calls get a second record with the outcome. `lattice verify` detects edits, reordering and gaps. Detecting a cut-off end needs a checkpoint saved elsewhere, which `lattice checkpoint` exports.

If the decision record cannot be written, the call is refused. If only the outcome record fails, the call has already happened, so the broker stops accepting new calls and reports it.

### 4.7 Example policy

```yaml
version: 1
shell: deny                 # deny | allow-unsafe
session:
  ttl: 8h
  filesystem: { roots: { src: ./src }, access: read-write }
  postgres:   { tables: [public.orders, public.items], access: read, max_rows: 100 }
agents:
  reviewer: { filesystem: { access: read }, postgres: none }
  "*":      { filesystem: { access: read }, postgres: none }
on_compact: { revoke_handles: true, drop: [] }
```

The built-in Read, Edit, Write, Glob and Grep tools are checked against the same roots through the hook. Built-in tools the broker does not recognise, and MCP servers not routed through it, are denied by default. The policy file, broker data and `.claude/` settings are never writable by an agent, even when they sit inside an allowed root.

## 5. Build plan

| Module | Responsibility | Depends on |
|---|---|---|
| `scope` | Types, intersection, subset check, policy parser | none |
| `token` | Biscuit issue, narrow, verify | scope |
| `epoch` | Lifecycle, revocation, handles, storage | scope, token |
| `receipts` | Signed chain, verify, checkpoint | none |
| `project` | Scope + upstream schema → visible schema | scope |
| `proxy` | MCP in and out, admissions, enforcement | all above |
| `adapters` | Filesystem, Postgres, GitHub | project, proxy |
| `host-claude` | Hooks, agent definitions | epoch, proxy |
| `cli` | `init`, `serve`, `doctor`, `status`, `grant`, `verify`, `checkpoint` | all |

### M0: Prove the risky parts (go / no-go)

Throwaway code only. Findings go in `docs/m0-findings.md`.

| Test | Pass | If it fails |
|---|---|---|
| Hook sees the right `agent_id` for parent, child, nested and parallel subagents | 100% of 50 calls | Dedicated connection per agent only |
| Hook arguments match what reaches the MCP server | Exact match after normalising JSON | Match on a tool-use ID if one is sent, else as above |
| Compaction fires a usable hook, in main sessions **and** subagents | Handles replaced before the next call | Limit the compaction claim to main sessions |
| Tool list refreshes after a change | Measured, not required | Keep lists fixed for the session |
| Biscuit 0.7.0 works on Windows with Node 24 | Issue, narrow, verify and reject | Signed-chain token behind the same interface |
| Agent can work with root handles | At least 9 of 10 small tasks, with no more than 20% extra tool calls | Rethink handles before going further |

**Stop the project if** neither identity method works, or handles make the agent clearly worse and one redesign does not fix it.

### M1: Core that cannot widen

- [ ] Repository, strict TypeScript, CI on Windows and Linux.
- [ ] Scope types, intersection and subset check. *Done when* randomised tests show a child never permits a call its parent would refuse.
- [ ] Policy parser with exact error locations. Unknown keys are errors.
- [ ] Tokens. *Done when* scope and Biscuit checks agree on 10,000 random cases.
- [ ] Receipts. *Done when* every single-record edit, removal from the middle or swap is detected.

### M2: One server, end to end

- [ ] Proxy over HTTP and stdio, supporting MCP 2026-07-28 and the earlier handshake.
- [ ] Epochs, handles and SQLite storage. *Done when* a restart cannot revive a revoked handle.
- [ ] Schema projection. *Done when* output is byte-identical for the same scope.
- [ ] Filesystem adapter. *Done when* the Windows and Linux path-escape tests all pass.

**Checkpoint:** you can use it on the filesystem server and review the experience.

### M3: Lifecycle

- [ ] Hooks and single-use admissions, failing closed.
- [ ] Subagent narrowing, including nested, parallel and resumed agents.
- [ ] Compaction and resume.
- [ ] `init` (shows changes before writing them) and `doctor` (reports every bypass it finds).

**Checkpoint:** the three moments in section 3 work live in Claude Code.

### M4: Postgres and GitHub

- [ ] Postgres adapter against a disposable Docker database.
- [ ] GitHub adapter against a throwaway repository you choose. You create the narrow token and put it in your environment yourself.

### M5: Harden and release

- [ ] Attack suite, security review and performance pass.
- [ ] README, threat model and a recorded demo.
- [ ] Package ready. **Publishing to npm or GitHub needs your separate approval.**

**Order:** M0 → M1 → M2 → M3 → M4 → M5. Receipts and scope can be built side by side, as can the two M4 adapters.

**Effort:** if I build it, writing the code and tests is roughly 30–45 minutes of generation across all milestones. Test runs, live sessions, debugging and your reviews come on top and will take longer than that. I will stop at each checkpoint.

## 6. Engineering rules

**Stack:** Node 24 LTS, TypeScript strict, MCP TypeScript SDK 2.x, `@biscuit-auth/biscuit-wasm` 0.7.0, SQLite, Zod, Vitest, fast-check. Versions are pinned.

```
src/{scope,token,epoch,receipts,project,proxy,adapters,host-claude,cli}/
test/{unit,property,contract,attack,live}/
docs/  examples/
```

```
npm run build        npm run lint        npm run typecheck
npm test             # unit + property + contract, in parallel
npm run test:attack  npm run test:live   # live needs a signed-in Claude Code
```

**Style:** decisions are values, never exceptions, and an error is always a denial.

```ts
export type Decision =
  | { allow: true; scopeHash: string }
  | { allow: false; reason: DenyReason };

export function authorize(call: ToolCall, scope: Scope): Decision {
  const grant = scope.tools.get(call.tool);
  if (!grant) return { allow: false, reason: "tool_not_granted" };
  return checkParams(call.args, grant.params);
}
```

**Testing:** test-first. Randomised tests cover the narrowing rules, contract tests cover each real server, and an attack suite covers escapes. Attacks include path traversal, stolen parent handles, replay, forged hook calls, parallel spawns, a mid-compaction call, attempts to edit the policy, SQL identifiers, and changed upstream tools.

- **Always:** fail closed, write the failing test first, and keep secrets and raw arguments out of logs.
- **Ask first:** new runtime dependencies, changes to the policy format, edits to your global Claude settings, anything published.
- **Never:** let an agent widen its own scope, weaken an attack test to make it pass, or describe the product as tamper-proof.

## 7. V1 is done when

1. The three moments in section 3 work in a live Claude Code session on Windows, 20 runs each, with no out-of-scope call reaching a server.
2. The attack suite passes on Windows and Linux.
3. No randomised test finds a child scope wider than its parent.
4. Killing the broker mid-session blocks governed calls instead of letting them through.
5. The broker adds under 15 ms per call at the 95th percentile, hook time reported separately.
6. A new user goes from install to a protected session in under 10 minutes.
7. No raw argument or secret appears in receipts or logs.

## 8. Main risks

| Risk | Response |
|---|---|
| Claude Code changes its hook behaviour | Isolate it in `host-claude`, run contract tests per version, state the minimum version |
| The host adds native support for this | Keep the core host-independent. Receipts and handles stay useful |
| Blocking the shell makes a coding agent too limited | D2 opt-out now. A sandboxed shell is the first V2 candidate |
| Biscuit's WebAssembly package lags or breaks | Token interface with a tested fallback |
| Few people want it | Show the M3 demo to 5 target users before starting M4 |

## 9. Not verified yet

- Everything in the M0 table. It comes from documentation, not from tests on this machine.
- Which Postgres server to use, and the current setup of GitHub's official server.
- Rival features, which I read from their project pages. I did not run them. Part of TokenCrumb's page reached me as a summary.
- This plan had my own critical review only, not an independent one.
