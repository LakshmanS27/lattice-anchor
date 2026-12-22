import { randomBytes } from "node:crypto";
import { type Dirent, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { FilesystemAdapter, ProtectedPaths } from "../adapters/filesystem.js";
import { GenericAdapter } from "../adapters/generic.js";
import { GithubAdapter } from "../adapters/github.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { type Adapter, checkShape, type UpstreamTool } from "../adapters/types.js";
import { type Epoch, EpochManager, MAIN } from "../epoch/manager.js";
import { filesystemLaunch, type Launch, type Policy, PolicyError, profileSchema } from "../policy/policy.js";
import { openKeys, type ReceiptBody, type ReceiptKeys, ReceiptLog } from "../receipts/log.js";
import { authorize, canonicalJson, sha256 } from "../scope/ops.js";
import { type Decision, type DenyReason, deny, type Scope } from "../scope/types.js";
import { stateBase, steadyClock } from "../state.js";
import { TokenAuthority } from "../token/biscuit.js";
import { connectUpstream, fingerprint, ToolPins, type Upstream, type UpstreamResult } from "./upstream.js";

const ADMISSION_TTL = 10 * 60_000;
export const SCOPE_TOOL = "lattice_scope";
export const DELEGATE_TOOL = "lattice_delegate";

export interface BrokerOptions {
  policy: Policy;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Replaces real servers in tests. */
  connect?: (server: string, launch: Launch, onChange: () => void) => Promise<Upstream>;
}
export type Principal = { kind: "session" } | { kind: "credential"; session: string };

interface Admission {
  session: string;
  agent: string;
  tool: string;
  argsHash: string;
  seq: number;
  created: number;
}
export type Verdict = { allow: true; seq: number } | { allow: false; reason: DenyReason; message: string };
type Ready = { allow: true; upstream?: { server: string; name: string; args: Record<string, unknown> }; handles: string[] };

const MESSAGES: Record<DenyReason, string> = {
  tool_not_granted: "This tool is not in your current permissions.",
  argument_out_of_scope: "That resource is outside your current permissions.",
  token_rejected: "The permission token did not allow this call.",
  invalid_arguments: "The arguments are not valid.",
  unknown_handle: "That handle is not current. Call lattice_scope to get current handles.",
  protected_path: "That location is protected and cannot be used by an agent.",
  unknown_agent: "This agent has no active permissions.",
  no_admission: "This call was not authorised by the host's hook.",
  epoch_ended: "Your permissions changed before this call ran. Call lattice_scope and try again.",
  tool_quarantined: "This tool changed since it was approved, so it is blocked until the user runs: lattice approve-tools",
  shell_denied: "Shell commands are turned off by the lattice policy.",
  web_denied: "Web access is turned off by the lattice policy.",
  ungoverned_tool: "This tool is not covered by the lattice policy, so it is blocked.",
  delegation_too_wide: "You cannot give a subagent more than you have.",
  broker_halted: "The lattice broker stopped accepting calls because it could not write its log.",
  internal_error: "The lattice broker hit an error, so the call was refused.",
};

export class Broker {
  readonly epochs: EpochManager;
  readonly fs: FilesystemAdapter;
  private readonly adapters = new Map<string, Adapter>();
  private readonly upstreams = new Map<string, Upstream>();
  private readonly admissions = new Map<string, Admission>();
  private readonly pins: ToolPins;
  private halted = false;
  private closed = false;
  private readonly clock: () => number;
  /** True once the host has proved that its hooks reach this broker. */
  hooksSeen = false;
  /** Called when the host uses the tools connection. */
  onHostConnected: () => void = () => {};
  private extraDirs: string[] = [];
  /** Tells the MCP layer to announce a changed tool list. */
  onToolsChanged: () => void = () => {};
  readonly problems: string[] = [];

  private constructor(
    readonly policy: Policy,
    readonly receipts: ReceiptLog,
    readonly keys: ReceiptKeys,
    tokens: TokenAuthority,
    private readonly o: BrokerOptions,
  ) {
    this.clock = o.now ?? steadyClock();
    const home = homedir();
    const custom = (o.env ?? process.env).CLAUDE_CONFIG_DIR;
    const configDirs = custom ? [resolve(custom)] : [];
    this.fs = new FilesystemAdapter(
      new ProtectedPaths(
        [
          policy.policyPath,
          join(policy.projectRoot, ".claude"),
          join(policy.projectRoot, ".mcp.json"),
          join(policy.projectRoot, ".git"),
          join(home, ".claude"),
          join(home, ".claude.json"),
          ...configDirs.flatMap((d) => [d, join(d, ".claude.json")]),
          ...[join(policy.projectRoot, ".claude"), join(policy.projectRoot, ".git", "hooks"), join(home, ".claude"), ...configDirs].flatMap(linksIn),
        ],
        [o.stateDir, stateBase()],
      ),
    );
    this.adapters.set("filesystem", this.fs).set("postgres", new PostgresAdapter()).set("github", new GithubAdapter());
    for (const n of Object.keys(policy.file.session.custom)) this.adapters.set(n, new GenericAdapter(n));
    this.pins = new ToolPins(join(o.stateDir, "state.db"));
    this.epochs = new EpochManager({
      dbFile: join(o.stateDir, "state.db"),
      tokens,
      receipts,
      resources: (s) => [...this.adapters.values()].flatMap((a) => a.resources(s)),
      now: this.clock,
    });
  }

  static async open(o: BrokerOptions): Promise<Broker> {
    mkdirSync(join(o.stateDir, "receipts"), { recursive: true, mode: 0o700 });
    const keys = openKeys(o.stateDir);
    const tokens = await TokenAuthority.open(join(o.stateDir, "token.key"));
    const file = join(o.stateDir, "receipts", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.jsonl`);
    const broker = new Broker(o.policy, new ReceiptLog(file, keys, o.policy.hash), keys, tokens, o);
    for (const dir of o.policy.labels.keys()) broker.refuseExposed(dir);
    await Promise.all(Object.entries(o.policy.launches).map(([server, launch]) => broker.connect(server, launch)));
    return broker;
  }

  private refuseExposed(dir: string): void {
    if (this.fs.protectedPaths.exposes(dir))
      throw new PolicyError(`${dir} contains or is inside lattice's private files, so it cannot be given to agents. Choose a more specific folder.`);
  }

  private get now(): number {
    return this.clock();
  }

  private async connect(server: string, launch: Launch): Promise<void> {
    const changed = () => this.onToolsChanged();
    try {
      const up = await (this.o.connect ? this.o.connect(server, launch, changed) : connectUpstream(server, launch, this.o.env ?? process.env, changed));
      this.pins.admit(server, up.tools());
      const old = this.upstreams.get(server);
      this.upstreams.set(server, up);
      await old?.close();
      const blocked = up.tools().filter((t) => !this.pins.trusted(server, t));
      if (blocked.length) this.problems.push(`${server}: ${blocked.length} new or changed tool(s) are blocked. Review them, then run: lattice approve-tools`);
    } catch (e) {
      this.problems.push((e as Error).message);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.allSettled([...this.upstreams.values()].map((u) => u.close()));
    this.epochs.close();
    this.pins.close();
    try {
      this.receipts.close();
    } catch {
      /* An unclosed log is reported by "lattice verify". */
    }
  }

  // ── Tool list ────────────────────────────────────────────────────────

  private trustedTools(server: string): UpstreamTool[] {
    return (this.upstreams.get(server)?.tools() ?? []).filter((t) => this.pins.trusted(server, t));
  }

  private visible(server: string, scope: Scope): UpstreamTool[] {
    if (!this.upstreams.has(server)) return [];
    return this.adapters.get(server)?.project(this.trustedTools(server), scope) ?? [];
  }

  /**
   * Subagents share the main agent's connection, so the shared list shows what
   * the main agent has. Each call is still checked against its own agent.
   */
  listTools(p: Principal): UpstreamTool[] {
    const session = p.kind === "credential" ? p.session : this.epochs.currentSession;
    const epoch = session ? this.epochs.active(session, MAIN) : undefined;
    const scope = epoch?.scope ?? (p.kind === "session" ? this.policy.session : { tools: {} });
    const tools = [...this.adapters.keys()].sort().flatMap((server) => this.visible(server, scope).map((t) => ({ ...t, name: `${server}_${t.name}` })));
    return p.kind === "credential" ? [SCOPE_SCHEMA, ...tools] : [DELEGATE_SCHEMA, SCOPE_SCHEMA, ...tools];
  }

  // ── Decisions ────────────────────────────────────────────────────────

  private evaluate(epoch: Epoch, visibleName: string, args: Record<string, unknown>): Ready | (Decision & { allow: false }) {
    if (visibleName === SCOPE_TOOL || visibleName === DELEGATE_TOOL) return { allow: true, handles: [] };
    const server = [...this.adapters.keys()].find((s) => visibleName.startsWith(`${s}_`));
    if (!server) return deny("tool_not_granted");
    const name = visibleName.slice(server.length + 1);
    const adapter = this.adapters.get(server) as Adapter;
    const tool = this.visible(server, epoch.scope).find((t) => t.name === name);
    if (!tool) {
      const raw = this.upstreams
        .get(server)
        ?.tools()
        .find((t) => t.name === name);
      return deny(raw && !this.pins.trusted(server, raw) ? "tool_quarantined" : "tool_not_granted");
    }
    const shape = checkShape(tool.inputSchema, args);
    if (shape && !shape.ok) return deny(shape.reason, shape.detail);
    const r = adapter.resolve(name, args, this.epochs.lookup(epoch), epoch.scope);
    if (!r.ok) return deny(r.reason, r.detail);
    if (!this.trustedTools(server).some((t) => t.name === r.upstream.name)) return deny("tool_quarantined");
    const byScope = authorize(r.call, epoch.scope);
    if (!byScope.allow) return byScope;
    const byToken = this.epochs.authorize(epoch, r.call);
    if (!byToken.allow) return byToken;
    return { allow: true, upstream: { server, ...r.upstream }, handles: r.handles };
  }

  /** Records a decision. If it cannot be recorded, nothing is allowed. */
  record(who: { session: string; agent: string; epoch?: string }, tool: string, args: unknown, d: Decision, handles: string[] = []): Verdict {
    if (this.halted) return { allow: false, reason: "broker_halted", message: MESSAGES.broker_halted };
    let args_mac: string;
    if (tooDeep(args)) {
      args_mac = this.receipts.mac("unreadable");
      d = deny("invalid_arguments", "The arguments are nested too deeply.");
    } else args_mac = this.receipts.mac(args);
    try {
      const body: ReceiptBody = { kind: "decision", ...who, tool: tool.slice(0, 200), args_mac, decision: d.allow ? "allow" : "deny" };
      if (handles.length) body.handles = handles.map((h) => this.receipts.mac(h));
      if (!d.allow) body.reason = d.reason;
      const seq = this.receipts.append(body);
      return d.allow ? { allow: true, seq } : { allow: false, reason: d.reason, message: d.detail ?? MESSAGES[d.reason] };
    } catch {
      this.halted = true;
      return { allow: false, reason: "broker_halted", message: MESSAGES.broker_halted };
    }
  }

  outcome(seq: number, ok: boolean, who: { session: string; agent: string }, attribution?: "ambiguous"): void {
    try {
      this.receipts.append({ kind: "outcome", ...who, ref: seq, reason: ok ? "ok" : "error", ...(attribution ? { attribution } : {}) });
    } catch {
      this.halted = true;
    }
  }

  /** Called from the host's pre-tool hook, which is the only place that knows which agent is acting. */
  admit(session: string, agent: string, visibleName: string, args: Record<string, unknown>, toolUseId: string): Verdict {
    const epoch = this.epochs.active(session, agent);
    const d = tooDeep(args) ? deny("invalid_arguments") : epoch ? this.evaluate(epoch, visibleName, args) : deny("unknown_agent");
    const v = this.record({ session, agent, epoch: epoch?.id }, visibleName, args, d, d.allow ? d.handles : []);
    if (v.allow) {
      for (const [k, a] of this.admissions) if (this.now - a.created > ADMISSION_TTL) this.admissions.delete(k);
      this.admissions.set(toolUseId, { session, agent, tool: visibleName, argsHash: sha256(canonicalJson(args)), seq: v.seq, created: this.now });
    }
    return v;
  }

  dropAdmission(toolUseId: string): void {
    this.admissions.delete(toolUseId);
  }

  private take(tool: string, args: unknown, toolUseId: unknown): { admission: Admission; ambiguous: boolean } | undefined {
    const argsHash = sha256(canonicalJson(args));
    const matches = (a: Admission | undefined): a is Admission => !!a && a.tool === tool && a.argsHash === argsHash && this.now - a.created <= ADMISSION_TTL;
    if (typeof toolUseId === "string") {
      const a = this.admissions.get(toolUseId);
      this.admissions.delete(toolUseId);
      return matches(a) ? { admission: a, ambiguous: false } : undefined;
    }
    // The ID is not part of Claude Code's documented contract. Without it, match the call itself.
    const found = [...this.admissions].filter(([, a]) => matches(a));
    const first = found[0];
    if (!first) return undefined;
    this.admissions.delete(first[0]);
    return { admission: first[1], ambiguous: new Set(found.map(([, a]) => `${a.session}\0${a.agent}`)).size > 1 };
  }

  async callTool(p: Principal, name: string, args: Record<string, unknown>, toolUseId: unknown, signal?: AbortSignal): Promise<UpstreamResult> {
    const refuse = (v: Verdict): UpstreamResult => ({
      isError: true,
      content: [{ type: "text", text: v.allow ? "" : `Blocked by lattice (${v.reason}): ${v.message}` }],
    });
    if (tooDeep(args)) return refuse(this.record({ session: "unknown", agent: "unknown" }, name, args, deny("invalid_arguments")));
    let who = { session: p.kind === "credential" ? p.session : "unknown", agent: p.kind === "credential" ? MAIN : "unknown" };
    let seq: number | undefined;
    let ambiguous = false;
    if (p.kind === "session") {
      const taken = this.take(name, args, toolUseId);
      if (!taken) return refuse(this.record(who, name, args, deny("no_admission")));
      who = { session: taken.admission.session, agent: taken.admission.agent };
      seq = taken.admission.seq;
      ambiguous = taken.ambiguous;
    }
    // Checked again here: a compaction or a permission prompt may have come between.
    const epoch = this.epochs.active(who.session, who.agent);
    const d = epoch ? this.evaluate(epoch, name, args) : deny("epoch_ended");
    if (!d.allow) return refuse(this.record({ ...who, epoch: epoch?.id }, name, args, d));
    if (seq === undefined) {
      const v = this.record({ ...who, epoch: epoch?.id }, name, args, d, d.handles);
      if (!v.allow) return refuse(v);
      seq = v.seq;
    } else if (this.halted) return refuse({ allow: false, reason: "broker_halted", message: MESSAGES.broker_halted });

    let result: UpstreamResult;
    try {
      if (!d.upstream) result = name === SCOPE_TOOL ? text(this.describe(epoch as Epoch)) : this.delegate(epoch as Epoch, args);
      else {
        const up = this.upstreams.get(d.upstream.server);
        if (!up) throw new Error("not connected");
        result = shorten(await up.call(d.upstream.name, d.upstream.args, signal));
      }
    } catch {
      result = { isError: true, content: [{ type: "text", text: "The tool's server failed or did not answer." }] };
    }
    this.outcome(seq, !result.isError, who, ambiguous ? "ambiguous" : undefined);
    return result;
  }

  private delegate(epoch: Epoch, args: Record<string, unknown>): UpstreamResult {
    const parsed = profileSchema.safeParse(args);
    if (!parsed.success)
      return {
        isError: true,
        content: [{ type: "text", text: `Not a valid request: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}` }],
      };
    try {
      if (!this.epochs.delegate(epoch, this.policy.request(parsed.data)))
        return { isError: true, content: [{ type: "text", text: MESSAGES.delegation_too_wide }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof PolicyError ? e.message : MESSAGES.internal_error }] };
    }
    return text("The next subagent you start is limited to this, or less if its type allows less. Anything you left out is not given.");
  }

  /** Plain-language summary for the agent, with its current handles. */
  describe(epoch: Epoch): string {
    const handles = this.epochs.handles(epoch);
    const lines = ["Your permissions are enforced by lattice. Calls outside them are blocked."];
    for (const h of handles) {
      const label = this.policy.labels.get(h.value);
      const only: Scope = { tools: epoch.scope.tools };
      const tools = Object.entries(only.tools)
        .filter(([, alts]) =>
          alts.some((p) =>
            Object.values(p).some((c) => (c.kind === "within" && c.dirs.includes(h.value)) || (c.kind === "oneOf" && c.values.includes(h.value))),
          ),
        )
        .map(([t]) => t.replace(".", "_"));
      const kind = h.type === "dir" ? `folder ${label ? `"${label}" ` : ""}(${h.value})` : h.type === "table" ? `table ${h.value}` : `repository ${h.value}`;
      lines.push(`- ${h.id}: ${kind}. Tools: ${tools.join(", ")}`);
    }
    const other = Object.keys(epoch.scope.tools).filter((t) => !["filesystem", "postgres", "github"].includes(t.split(".")[0] as string));
    if (other.length) lines.push(`- Other tools: ${other.map((t) => t.replace(".", "_")).join(", ")}`);
    if (!Object.keys(epoch.scope.tools).length) lines.push("- You have no tools or resources.");
    lines.push(this.policy.file.shell === "deny" ? "- Shell commands are off." : "- Shell commands are on and are NOT limited by lattice.");
    lines.push(`- Web access is ${this.policy.file.web === "deny" ? "off" : "on"}.`);
    if (epoch.tempExpires !== null)
      lines.push(`- Some of this is a temporary grant that ends at ${new Date(epoch.tempExpires).toISOString()} or when the conversation is compacted.`);
    lines.push("Handles stop working after the conversation is compacted. Call lattice_scope for new ones.");
    return lines.join("\n");
  }

  // ── Admin (the person, never an agent) ───────────────────────────────

  async grant(
    session: string | undefined,
    fragment: { roots?: { path: string; access: "read" | "read-write" | "full" }[]; tables?: string[]; repos?: string[]; repoAccess?: "read" | "read-write" },
    scope: Scope,
    ttlMs: number,
  ): Promise<Epoch | undefined> {
    const target = session ?? this.epochs.currentSession;
    if (!target) return undefined;
    for (const r of fragment.roots ?? []) this.refuseExposed(r.path);
    const known = new Set([...this.policy.labels.keys(), ...this.extraDirs]);
    const fresh = (fragment.roots ?? []).map((r) => r.path).filter((d) => !known.has(d));
    if (fresh.length) {
      if (this.policy.file.servers.filesystem) throw new Error("A custom filesystem server is set, so new folders must be added to the policy instead.");
      this.extraDirs.push(...fresh);
      await this.connect("filesystem", filesystemLaunch([...this.policy.labels.keys(), ...this.extraDirs]));
    }
    const epoch = this.epochs.grant(target, scope, ttlMs);
    if (epoch) this.onToolsChanged();
    return epoch;
  }

  /** Tools that are blocked because they are new or changed. */
  changedTools(): { server: string; tool: UpstreamTool; print: string }[] {
    return [...this.upstreams].flatMap(([server, up]) =>
      up
        .tools()
        .filter((t) => !this.pins.trusted(server, t))
        .map((tool) => ({ server, tool, print: fingerprint(tool) })),
    );
  }

  /** Accepts exactly the versions the person was shown. */
  approveTools(prints: string[]): string[] {
    const chosen = this.changedTools().filter((c) => prints.includes(c.print));
    for (const c of chosen) {
      this.receipts.append({ kind: "approve", tool: `${c.server}_${c.tool.name}`, reason: c.print });
      this.pins.approve(c.server, [c.tool]);
    }
    this.onToolsChanged();
    return chosen.map((c) => `${c.server}_${c.tool.name}`);
  }
}

const MAX_DEPTH = 40;
function tooDeep(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true;
  return typeof value === "object" && value !== null && Object.values(value).some((v) => tooDeep(v, depth + 1));
}

const MAX_LINK_SCAN = 20_000;
/** History and caches: large, and nothing in them is run. */
const NO_SCAN = new Set(["projects", "todos", "shell-snapshots", "file-history", "statsig", "debug"]);
/** Settings, skills and hooks may be links. Their targets need protecting too, or they could be changed from the other end. */
function linksIn(top: string): string[] {
  const links: string[] = [];
  const queue = [top];
  let seen = 0;
  for (let dir = queue.pop(); dir !== undefined; dir = queue.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > MAX_LINK_SCAN) throw new PolicyError(`${top} has too many files to check for links.`);
      if (e.isSymbolicLink()) links.push(join(dir, e.name));
      else if (e.isDirectory() && !(dir === top && NO_SCAN.has(e.name))) queue.push(join(dir, e.name));
    }
  }
  return links;
}

/** Claude Code saves longer results to a file that the agent may not open, so shorten them here. */
const MAX_RESULT = 60_000;
function shorten(result: UpstreamResult): UpstreamResult {
  let left = MAX_RESULT;
  let cut = false;
  const content = result.content.map((c) => {
    const part = c as { type?: string; text?: string };
    if (part.type !== "text" || typeof part.text !== "string") return c;
    const kept = part.text.slice(0, left);
    cut ||= kept.length < part.text.length;
    left -= kept.length;
    return { ...part, text: kept };
  });
  if (!cut) return result;
  content.push({
    type: "text",
    text: `[Shortened by lattice to ${MAX_RESULT} characters. Ask for less at a time, for example with "head" or "tail" when reading a file.]`,
  });
  return { content, isError: result.isError };
}

const text = (t: string): UpstreamResult => ({ content: [{ type: "text", text: t }] });

const SCOPE_SCHEMA: UpstreamTool = {
  name: SCOPE_TOOL,
  description: "Show what you are allowed to use right now, with your current handles. Call this first, and again after any handle stops working.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const DELEGATE_SCHEMA: UpstreamTool = {
  name: DELEGATE_TOOL,
  description:
    'Limit the next subagent you start to less than you have. Name folders by their short name. Use "none" to give nothing or "inherit" to give what you have. Anything left out is not given.',
  inputSchema: {
    type: "object",
    properties: {
      filesystem: {
        anyOf: [
          { enum: ["none", "inherit"] },
          { type: "object", properties: { roots: { type: "array", items: { type: "string" } }, access: { enum: ["read", "read-write", "full"] } } },
        ],
      },
      postgres: {
        anyOf: [
          { enum: ["none", "inherit"] },
          { type: "object", properties: { tables: { type: "array", items: { type: "string" } }, max_rows: { type: "integer" } } },
        ],
      },
      github: {
        anyOf: [
          { enum: ["none", "inherit"] },
          { type: "object", properties: { repos: { type: "array", items: { type: "string" } }, access: { enum: ["read", "read-write"] } } },
        ],
      },
    },
    additionalProperties: false,
  },
};
