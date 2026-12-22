import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Lookup, Resource } from "../adapters/types.js";
import type { ReceiptLog } from "../receipts/log.js";
import { isSubset, joinForHumanGrant, meet, normalize, scopeHash, sha256, without } from "../scope/ops.js";
import { type Decision, EMPTY_SCOPE, type Scope, type ToolCall } from "../scope/types.js";
import type { TokenAuthority } from "../token/biscuit.js";

export const MAIN = "main";

export interface Epoch {
  id: string;
  session: string;
  agent: string;
  agentType: string | null;
  /** Usually one. More when the host left it unclear who started this agent. */
  parents: string[];
  scope: Scope;
  /** Scope without temporary grants. */
  base: Scope;
  token: string;
  commit: string;
  expires: number;
  tempExpires: number | null;
  /** Tools taken away for good by compaction. */
  dropped: string[];
}
interface Row {
  id: string;
  session: string;
  agent: string;
  agent_type: string | null;
  parents: string;
  scope: string;
  base: string;
  token: string;
  commit_hash: string;
  expires: number;
  temp_expires: number | null;
  dropped: string;
}
interface PendingSpawn {
  session: string;
  toolUseId: string;
  parent: string;
  type: string;
  requested?: Scope;
  created: number;
  finished?: number;
  /** Unclear starts this spawn might explain. */
  maybe: number;
}

const NO_PARENT_TTL = 10 * 60_000;
/** How long a finished spawn, or one whose parent ended, can still explain a late start. */
const FINISHED_GRACE = 60_000;

export interface EpochDeps {
  dbFile: string;
  tokens: TokenAuthority;
  receipts: ReceiptLog;
  resources: (scope: Scope) => Resource[];
  now?: () => number;
}

/** Owns which agent has which permissions, and when they end. */
export class EpochManager {
  private readonly db: DatabaseSync;
  private readonly pending: PendingSpawn[] = [];
  private readonly requests = new Map<string, Scope>();
  private readonly now: () => number;
  /** Compactions that have not been saved yet. Until they are, the agent's old permissions must not be used. */
  private readonly overdue = new Map<string, string[]>();
  private readonly compacting = new Set<string>();
  private afterCommit: (() => void)[] = [];
  /** The session this broker is serving. Other brokers may share the database. */
  currentSession: string | undefined;

  constructor(private readonly d: EpochDeps) {
    this.now = d.now ?? Date.now;
    this.db = new DatabaseSync(d.dbFile);
    this.db.exec(`
      PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS epochs (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, agent TEXT NOT NULL, agent_type TEXT, parents TEXT NOT NULL,
        scope TEXT NOT NULL, base TEXT NOT NULL, token TEXT NOT NULL, commit_hash TEXT NOT NULL,
        expires INTEGER NOT NULL, temp_expires INTEGER, dropped TEXT NOT NULL, active INTEGER NOT NULL, ord INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON epochs(session, agent) WHERE active = 1;
      CREATE INDEX IF NOT EXISTS by_agent ON epochs(session, agent, ord);
      CREATE TABLE IF NOT EXISTS handles (
        id TEXT PRIMARY KEY, epoch TEXT NOT NULL, type TEXT NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS by_epoch ON handles(epoch);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ── Reading ──────────────────────────────────────────────────────────

  /** Throws, which refuses the call, if a compaction could not be saved. */
  active(session: string, agent: string): Epoch | undefined {
    const key = `${session}\0${agent}`;
    const drop = this.overdue.get(key);
    if (drop && !this.compacting.has(key)) return this.compact(session, agent, drop);
    // A parent's expiry must reach its children even if only the child is busy.
    const link = this.db.prepare("SELECT parents FROM epochs WHERE session = ? AND agent = ? AND active = 1").get(session, agent) as
      | { parents: string }
      | undefined;
    if (!link) return undefined;
    if ((JSON.parse(link.parents) as string[]).some((p) => !this.active(session, p))) {
      this.stopOrphan(session, agent);
      return undefined;
    }
    const row = this.db.prepare("SELECT * FROM epochs WHERE session = ? AND agent = ? AND active = 1").get(session, agent) as Row | undefined;
    if (!row) return undefined;
    const epoch = fromRow(row);
    if (epoch.expires <= this.now()) {
      this.revoke(epoch, "expired");
      return undefined;
    }
    if (epoch.tempExpires !== null && epoch.tempExpires <= this.now()) {
      this.tx(() => {
        // Another broker may have ended it since it was read.
        if (!this.db.prepare("SELECT 1 FROM epochs WHERE id = ? AND active = 1").get(epoch.id)) return;
        this.advance(epoch, epoch.base, "temporary grant ended", { temp: null });
        this.propagate(session, agent);
      });
      return this.active(session, agent);
    }
    return epoch;
  }

  private stopOrphan(session: string, agent: string): void {
    const row = this.db.prepare("SELECT * FROM epochs WHERE session = ? AND agent = ? AND active = 1").get(session, agent) as Row | undefined;
    if (row) this.revoke(fromRow(row), "parent ended");
  }

  private last(session: string, agent: string): Epoch | undefined {
    const row = this.db.prepare("SELECT * FROM epochs WHERE session = ? AND agent = ? ORDER BY ord DESC LIMIT 1").get(session, agent) as Row | undefined;
    return row && fromRow(row);
  }

  isChild(session: string, parent: string, agent: string): boolean {
    return this.last(session, agent)?.parents.includes(parent) ?? false;
  }

  listActive(): Epoch[] {
    return (this.db.prepare("SELECT * FROM epochs WHERE active = 1 ORDER BY ord").all() as unknown as Row[]).map(fromRow).filter((e) => e.expires > this.now());
  }

  lookup(epoch: Epoch): Lookup {
    return (handle, type) => {
      if (typeof handle !== "string") return undefined;
      const row = this.db.prepare("SELECT value FROM handles WHERE id = ? AND epoch = ? AND type = ?").get(handle, epoch.id, type) as
        | { value: string }
        | undefined;
      return row?.value;
    };
  }

  handles(epoch: Epoch): (Resource & { id: string })[] {
    return this.db.prepare("SELECT id, type, value FROM handles WHERE epoch = ? ORDER BY type, value").all(epoch.id) as unknown as (Resource & {
      id: string;
    })[];
  }

  authorize(epoch: Epoch, call: ToolCall): Decision {
    return this.d.tokens.authorize(epoch.token, epoch.scope, call, this.now());
  }

  // ── Lifecycle ────────────────────────────────────────────────────────

  /** A returning or forked session never gets more than it last had. */
  startSession(session: string, source: string, scope: Scope, ttlMs: number): Epoch {
    return this.tx(() => {
      let start = scope;
      const known = this.last(session, MAIN);
      if (known) start = meet(scope, known.base);
      else if (source === "fork" || source === "resume") start = without(scope, this.everyDrop());
      this.revokeAll(session, "session restarted");
      this.currentSession = session;
      return this.create({
        session,
        agent: MAIN,
        agentType: null,
        from: [],
        scope: start,
        base: start,
        expires: this.now() + ttlMs,
        temp: null,
        dropped: known?.dropped,
        reason: `session ${source}`,
      });
    });
  }

  /** The host does not say which session a fork came from, so whatever compaction took from any of them stays gone. */
  private everyDrop(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT dropped FROM epochs WHERE agent = ? AND dropped <> '[]'").all(MAIN) as { dropped: string }[];
    return rows.flatMap((r) => JSON.parse(r.dropped));
  }

  /** An independent agent, identified by its own credential rather than by hooks. */
  startStandalone(session: string, agentType: string, scope: Scope, ttlMs: number): Epoch {
    return this.tx(() =>
      this.create({ session, agent: MAIN, agentType, from: [], scope, base: scope, expires: this.now() + ttlMs, temp: null, reason: "credential issued" }),
    );
  }

  /** Applies to the next subagent this agent starts. */
  delegate(epoch: Epoch, requested: Scope): boolean {
    if (!isSubset(requested, epoch.scope)) return false;
    this.requests.set(`${epoch.session}\0${epoch.agent}`, requested);
    this.d.receipts.append({ kind: "delegate", ...ids(epoch) });
    return true;
  }

  spawnRequested(epoch: Epoch, type: string, toolUseId: string): void {
    const key = `${epoch.session}\0${epoch.agent}`;
    const requested = this.requests.get(key);
    this.requests.delete(key);
    this.pending.push({ session: epoch.session, toolUseId, parent: epoch.agent, type, requested, created: this.now(), maybe: 0 });
  }

  /** Requests that were refused elsewhere never report back. The end of the turn shows they are over. */
  turnEnded(session: string, agent: string): void {
    for (const p of this.pending) if (p.session === session && p.parent === agent) p.finished ??= this.now();
  }

  spawnFinished(session: string, toolUseId: string): void {
    const p = this.pending.find((x) => x.session === session && x.toolUseId === toolUseId);
    if (p) p.finished ??= this.now();
  }

  /**
   * The host does not say who started a subagent. When several spawns are
   * outstanding, the child gets only what all of them would have allowed.
   */
  startSubagent(session: string, agent: string, type: string, profile: (type: string) => Scope): Epoch {
    return this.tx(() => {
      const known = this.last(session, agent);
      if (known) {
        const current = this.active(session, agent);
        if (current) return current;
        const parents = known.parents.map((p) => this.active(session, p));
        const alive = parents.length > 0 && parents.every((p) => p !== undefined);
        const scope = alive ? meet(known.base, profile(known.agentType ?? ""), ...parents.map((p) => (p as Epoch).scope)) : EMPTY_SCOPE;
        return this.create({
          session,
          agent,
          agentType: known.agentType,
          from: alive ? (parents as Epoch[]) : [],
          scope,
          base: scope,
          expires: parents[0]?.expires ?? this.now(),
          temp: null,
          reason: "subagent resumed",
        });
      }
      const now = this.now();
      for (let i = this.pending.length - 1; i >= 0; i--) {
        const p = this.pending[i] as PendingSpawn;
        if (p.finished === undefined && p.session === session && !this.active(session, p.parent)) p.finished = now;
        if (p.finished === undefined || now - p.finished <= FINISHED_GRACE) continue;
        this.pending.splice(i, 1);
        // The counts below compare against a group that has just changed, so start them again.
        for (const q of this.pending) if (q.session === p.session) q.maybe = 0;
      }
      // A start that matches no request gets nothing, and must not use up a request that belongs to another.
      const candidates = this.pending.filter((p) => p.session === session && p.type.trim().toLowerCase() === type.trim().toLowerCase());
      const parents = candidates.map((p) => this.active(session, p.parent));
      const alive = parents.length > 0 && parents.every((p) => p !== undefined);
      let scope: Scope = EMPTY_SCOPE;
      if (alive) {
        const ceilings = candidates.flatMap((p, i) => [(parents[i] as Epoch).scope, profile(p.type), ...(p.requested ? [p.requested] : [])]);
        scope = meet(profile(type), ...ceilings);
      }
      this.settle(candidates);
      const from = alive ? [...new Map((parents as Epoch[]).map((p) => [p.id, p])).values()] : [];
      return this.create({
        session,
        agent,
        agentType: type,
        from,
        scope,
        base: scope,
        expires: Math.min(...from.map((p) => p.expires), from.length ? Infinity : now + NO_PARENT_TTL),
        temp: null,
        reason: "subagent started",
      });
    });
  }

  /** Marks spawns as used, so a running parent is not mistaken for the parent of its own child's children. */
  private settle(candidates: PendingSpawn[]): void {
    if (!candidates.length) return;
    const key = (p: PendingSpawn) => `${p.parent}\0${p.type}\0${p.requested ? scopeHash(p.requested) : ""}`;
    const drop = (ps: PendingSpawn[]) => {
      for (const p of ps) this.pending.splice(this.pending.indexOf(p), 1);
    };
    if (new Set(candidates.map(key)).size <= 1) {
      drop(candidates.slice(0, 1));
      return;
    }
    for (const p of candidates) p.maybe++;
    if (candidates.every((p) => p.maybe >= candidates.length)) drop(candidates);
  }

  /** Old handles stop working, temporary grants end, and `drop` is removed for good. */
  compact(session: string, agent: string, drop: string[]): Epoch | undefined {
    const key = `${session}\0${agent}`;
    this.overdue.set(key, drop);
    this.compacting.add(key);
    try {
      return this.tx(() => {
        // Only once it is really saved: an outer change may still be undone.
        this.afterCommit.push(() => this.overdue.delete(key));
        const epoch = this.active(session, agent);
        if (!epoch) return undefined;
        const dropped = [...new Set([...epoch.dropped, ...drop])];
        const next = this.advance({ ...epoch, dropped }, without(epoch.base, drop), "conversation compacted", { temp: null });
        this.propagate(session, agent);
        return next;
      });
    } finally {
      this.compacting.delete(key);
    }
  }

  /** Only reachable from the person's own terminal. Starts a new root of authority. */
  grant(session: string, extra: Scope, ttlMs: number): Epoch | undefined {
    return this.tx(() => {
      const epoch = this.active(session, MAIN);
      if (!epoch) return undefined;
      this.deactivate(epoch, "grant");
      const scope = joinForHumanGrant(epoch.scope, extra);
      const until = Math.min(epoch.expires, this.now() + ttlMs);
      return this.create({
        session,
        agent: MAIN,
        agentType: epoch.agentType,
        from: [],
        scope,
        base: epoch.base,
        expires: epoch.expires,
        temp: Math.min(until, epoch.tempExpires ?? until),
        dropped: epoch.dropped,
        reason: "grant by user",
        kind: "grant",
      });
    });
  }

  stopAgent(session: string, agent: string, reason: string): void {
    this.tx(() => {
      const epoch = this.active(session, agent);
      if (epoch) this.revoke(epoch, reason);
    });
  }

  endSession(session: string): void {
    this.tx(() => this.revokeAll(session, "session ended"));
  }

  // ── Internals ────────────────────────────────────────────────────────

  private revokeAll(session: string, reason: string): void {
    const rows = this.db.prepare("SELECT * FROM epochs WHERE session = ? AND active = 1").all(session) as unknown as Row[];
    for (const row of rows) this.deactivate(fromRow(row), reason, true);
  }

  private revoke(epoch: Epoch, reason: string): void {
    this.tx(() => {
      this.deactivate(epoch, reason, true);
      for (const child of this.children(epoch.session, epoch.agent)) this.revoke(child, "parent ended");
    });
  }

  private children(session: string, agent: string): Epoch[] {
    const rows = this.db.prepare("SELECT * FROM epochs WHERE session = ? AND active = 1").all(session) as unknown as Row[];
    return rows.map(fromRow).filter((e) => e.parents.includes(agent));
  }

  /** Children keep working, minus anything their parent no longer has. */
  private propagate(session: string, agent: string): void {
    const parent = this.active(session, agent);
    for (const child of this.children(session, agent)) {
      const scope = parent ? meet(child.scope, parent.scope) : EMPTY_SCOPE;
      if (scopeHash(scope) !== scopeHash(child.scope)) this.advance(child, scope, "parent lost permissions", { temp: child.tempExpires });
      this.propagate(session, child.agent);
    }
  }

  private advance(epoch: Epoch, scope: Scope, reason: string, o: { temp: number | null }): Epoch {
    this.deactivate(epoch, reason);
    const same = scopeHash(scope) === scopeHash(epoch.scope);
    const token = same ? epoch.token : this.d.tokens.attenuate(epoch.token, scope, epoch.expires);
    return this.insert({ ...epoch, scope, base: meet(epoch.base, scope), token, tempExpires: o.temp }, epoch.commit, reason, "epoch");
  }

  private create(o: {
    session: string;
    agent: string;
    agentType: string | null;
    from: Epoch[];
    scope: Scope;
    base: Scope;
    expires: number;
    temp: number | null;
    reason: string;
    kind?: "grant";
    dropped?: string[];
  }): Epoch {
    const scope = normalize(o.scope);
    const [parent] = o.from;
    const token = parent ? this.d.tokens.attenuate(parent.token, scope, o.expires) : this.d.tokens.mint(scope, o.expires);
    return this.insert(
      {
        id: "",
        commit: "",
        session: o.session,
        agent: o.agent,
        agentType: o.agentType,
        parents: o.from.map((p) => p.agent),
        scope,
        base: normalize(o.base),
        token,
        expires: o.expires,
        tempExpires: o.temp,
        dropped: o.dropped ?? [],
      },
      parent?.commit ?? "",
      o.reason,
      o.kind ?? "epoch",
    );
  }

  private insert(e: Epoch, parentCommit: string, reason: string, kind: "epoch" | "grant"): Epoch {
    const id = `e_${randomBytes(12).toString("base64url")}`;
    const commit = sha256([parentCommit, id, e.session, e.agent, scopeHash(e.scope)].join("\n"));
    const epoch: Epoch = { ...e, id, commit };
    this.db
      .prepare(
        `INSERT INTO epochs (id, session, agent, agent_type, parents, scope, base, token, commit_hash, expires, temp_expires, dropped, active, ord)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, (SELECT COALESCE(MAX(ord), 0) + 1 FROM epochs))`,
      )
      .run(
        id,
        e.session,
        e.agent,
        e.agentType,
        JSON.stringify(e.parents),
        JSON.stringify(epoch.scope),
        JSON.stringify(epoch.base),
        e.token,
        commit,
        e.expires,
        e.tempExpires,
        JSON.stringify(e.dropped),
      );
    const add = this.db.prepare("INSERT INTO handles (id, epoch, type, value) VALUES (?, ?, ?, ?)");
    for (const r of this.d.resources(epoch.scope)) add.run(`h_${randomBytes(16).toString("base64url")}`, id, r.type, r.value);
    this.d.receipts.append({ kind, ...ids(epoch), commit, reason });
    return epoch;
  }

  private deactivate(epoch: Epoch, reason: string, record = false): void {
    this.db.prepare("UPDATE epochs SET active = 0 WHERE id = ?").run(epoch.id);
    this.db.prepare("DELETE FROM handles WHERE epoch = ?").run(epoch.id);
    if (record) this.d.receipts.append({ kind: "revoke", ...ids(epoch), reason });
  }

  private depth = 0;
  private tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      for (const done of this.afterCommit) done();
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.afterCommit = [];
      this.depth--;
    }
  }
}

const ids = (e: Epoch) => ({ session: e.session, agent: e.agent, epoch: e.id });

const fromRow = (r: Row): Epoch => ({
  id: r.id,
  session: r.session,
  agent: r.agent,
  agentType: r.agent_type,
  parents: JSON.parse(r.parents),
  scope: JSON.parse(r.scope),
  base: JSON.parse(r.base),
  token: r.token,
  commit: r.commit_hash,
  expires: Number(r.expires),
  tempExpires: r.temp_expires === null ? null : Number(r.temp_expires),
  dropped: JSON.parse(r.dropped),
});
