import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ClaudeHooks, type HookInput } from "../src/host-claude/hooks.js";
import { type Launch, loadPolicy } from "../src/policy/policy.js";
import { Broker } from "../src/proxy/broker.js";
import type { Upstream } from "../src/proxy/upstream.js";

export const POLICY = `version: 1
session:
  filesystem:
    roots:
      src: { path: ./src, access: read-write }
      docs: { path: ./docs, access: read }
agents:
  reviewer: { filesystem: { access: read } }
  writer: { filesystem: { roots: [src] } }
  "*": none
`;

export function project(policy = POLICY, files: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lattice-")));
  const all = { "src/a.ts": "alpha", "src/deep/b.ts": "beta", "docs/d.md": "docs", "secret.txt": "SECRET", "lattice.yaml": policy, ...files };
  for (const [f, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), text);
  }
  return { root, state: realpathSync(mkdtempSync(join(tmpdir(), "lattice-state-"))) };
}

type Connect = (server: string, launch: Launch, onChange: () => void) => Promise<Upstream>;

export async function rig(
  o: { policy?: string; files?: Record<string, string>; connect?: Connect; at?: { root: string; state: string }; env?: NodeJS.ProcessEnv } = {},
) {
  const { root, state } = o.at ?? project(o.policy, o.files);
  let clock = Date.now();
  const broker = await Broker.open({ policy: loadPolicy(join(root, "lattice.yaml")), stateDir: state, connect: o.connect, now: () => clock, env: o.env });
  const hooks = new ClaudeHooks(broker);
  let n = 0;
  const S = "s1";
  const send = (e: Partial<HookInput> & { hook_event_name: string }) =>
    hooks.handle({ session_id: S, cwd: root, ...e }) as {
      hookSpecificOutput?: { additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string };
    };
  const id = () => `toolu_${++n}_${root.slice(-6)}`;
  const as = (agent?: string) => ({ ...(agent ? { agent_id: agent } : {}) });
  const pre = (tool: string, input: Record<string, unknown>, agent?: string, toolUseId = id()) => {
    const out = send({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: toolUseId, ...as(agent) });
    return { allowed: out.hookSpecificOutput?.permissionDecision !== "deny", reason: out.hookSpecificOutput?.permissionDecisionReason ?? "", id: toolUseId };
  };
  /** A full governed call: hook first, then MCP, as the host does it. */
  const call = async (tool: string, input: Record<string, unknown>, agent?: string) => {
    const p = pre(`mcp__lattice__${tool}`, input, agent);
    if (!p.allowed) return { ok: false, text: p.reason };
    const r = await broker.callTool({ kind: "session" }, tool, input, p.id);
    return { ok: !r.isError, text: (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n") };
  };
  const handles = (agent = "main", session = S) => {
    const e = broker.epochs.active(session, agent);
    return e ? Object.fromEntries(broker.epochs.handles(e).map((h) => [h.value.replace(`${root}/`, ""), h.id])) : {};
  };
  const spawn = (type: string, child: string, parent?: string) => {
    const p = pre("Agent", { subagent_type: type, prompt: "x" }, parent);
    if (p.allowed) send({ hook_event_name: "SubagentStart", agent_id: child, agent_type: type });
    return p;
  };
  return {
    root,
    state,
    broker,
    hooks,
    send,
    pre,
    call,
    handles,
    spawn,
    id,
    start: (source = "startup", session = S) => send({ hook_event_name: "SessionStart", source, session_id: session }),
    advance: (ms: number) => {
      clock += ms;
    },
    receipts: () =>
      readFileSync(broker.receipts.file, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    rawLog: () => readFileSync(broker.receipts.file, "utf8"),
  };
}
export type Rig = Awaited<ReturnType<typeof rig>>;
