import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { filesystemScope } from "../../src/adapters/filesystem.js";
import { steadyClock } from "../../src/state.js";
import { POLICY, project, type Rig, rig } from "../helpers.js";

let r: Rig;
afterEach(() => r?.broker.close());
const write = (agent?: string) => r.pre("Write", { file_path: join(r.root, "src/new.ts") }, agent).allowed;
const DROP = `${POLICY}on_compact: { drop: [filesystem.write_file] }\n`;

describe("a compaction that cannot be saved", () => {
  it("never leaves the old permissions working", async () => {
    r = await rig({ policy: DROP });
    r.start();
    const old = r.handles().src;
    const lock = new DatabaseSync(join(r.state, "state.db"));
    lock.exec("BEGIN IMMEDIATE");
    expect(() => r.start("compact")).toThrow();
    expect(() => write()).toThrow(); // the hook answers with an error, which the host treats as a block
    lock.exec("ROLLBACK");
    lock.close();
    expect(write()).toBe(false);
    expect(r.handles().src).not.toBe(old);
  }, 30_000);
  it("of one subagent does not lock the others", async () => {
    r = await rig({ policy: DROP });
    r.start();
    r.spawn("writer", "kid");
    const old = r.handles("kid").src;
    const lock = new DatabaseSync(join(r.state, "state.db"));
    lock.exec("BEGIN IMMEDIATE");
    expect(() => r.send({ hook_event_name: "PostCompact", agent_id: "kid" })).toThrow();
    lock.exec("ROLLBACK");
    lock.close();
    r.start("compact");
    expect(r.handles("kid").src).not.toBe(old);
    expect(write("kid")).toBe(false);
    r.send({ hook_event_name: "SubagentStop", agent_id: "kid" });
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }).allowed).toBe(true);
  }, 30_000);
  it("stops everything if the log was the cause", async () => {
    r = await rig();
    r.start();
    (r.broker.receipts as unknown as { broken: boolean }).broken = true;
    expect(() => r.start("compact")).toThrow();
    expect(() => write()).toThrow();
  });
});

describe("compaction events", () => {
  const compact = (event: string, agent?: string) =>
    r.send({ hook_event_name: event, ...(event === "SessionStart" ? { source: "compact" } : {}), ...(agent ? { agent_id: agent } : {}) });
  it.each([[["SessionStart", "PostCompact"]], [["PostCompact", "SessionStart"]], [["SessionStart"]], [["PostCompact"]]])(
    "renew only the compacted agent, whichever arrive: %s",
    async (events) => {
      r = await rig();
      r.start();
      r.spawn("writer", "kid");
      for (let round = 0; round < 2; round++) {
        const [main, kid] = [r.handles().src, r.handles("kid").src];
        let shown = "";
        for (const e of events) shown = compact(e, "kid").hookSpecificOutput?.additionalContext ?? shown;
        expect(r.handles().src).toBe(main);
        expect(r.handles("kid").src).not.toBe(kid);
        if (shown) expect(shown).toContain(r.handles("kid").src);
        expect((await r.call("filesystem_read_text_file", { root: r.handles("kid").src, path: "a.ts" }, "kid")).ok).toBe(true);
      }
      const main = r.handles().src;
      for (const e of events) compact(e);
      expect(r.handles().src).not.toBe(main);
    },
  );
});

describe("returning sessions", () => {
  it("a fork gets only what every earlier session had", async () => {
    r = await rig({ policy: DROP });
    r.start("startup", "old");
    r.start("compact", "old");
    r.start("startup", "newer");
    r.start("fork", "forked");
    expect(Object.keys(r.broker.epochs.active("forked", "main")?.scope.tools ?? {})).not.toContain("filesystem.write_file");
  });
  it("a fork is not held back by older policies or other sessions' limits", async () => {
    const at = project("version: 1\nsession: { filesystem: { roots: { docs: { path: ./docs, access: read } } } }\n");
    r = await rig({ at });
    r.start("startup", "old");
    await r.broker.close();
    writeFileSync(join(at.root, "lattice.yaml"), POLICY);
    r = await rig({ at });
    r.start("fork", "forked");
    expect(r.broker.epochs.active("forked", "main")?.scope).toEqual(r.broker.policy.session);
  });
  it("a resumed subagent follows the current policy", async () => {
    const at = project();
    r = await rig({ at });
    r.start();
    r.spawn("writer", "kid");
    expect(write("kid")).toBe(true);
    await r.broker.close();
    writeFileSync(join(at.root, "lattice.yaml"), POLICY.replace("writer: { filesystem: { roots: [src] } }", "writer: none"));
    r = await rig({ at });
    r.start("resume");
    r.send({ hook_event_name: "SubagentStart", agent_id: "kid", agent_type: "writer" });
    expect(write("kid")).toBe(false);
  });
});

describe("matching a subagent to the agent that started it", () => {
  const start = (id: string, type: string) => r.send({ hook_event_name: "SubagentStart", agent_id: id, agent_type: type });
  const ask = (type: string, by?: string) => r.pre("Agent", { subagent_type: type, prompt: "x" }, by);
  const setup = async () => {
    r = await rig();
    r.start();
    r.spawn("reviewer", "kid");
    ask("writer", "kid");
    ask("writer");
  };
  it("stays narrow after a long wait", async () => {
    await setup();
    r.advance(60 * 60_000);
    start("x", "writer");
    expect(write("x")).toBe(false);
  });
  it("stays narrow after an unexplained start, which itself gets nothing", async () => {
    await setup();
    start("stray", "mystery");
    expect(r.handles("stray")).toEqual({});
    start("x", "writer");
    expect(write("x")).toBe(false);
  });
  it("stays narrow when the host spells the type differently", async () => {
    await setup();
    start("x", "Writer");
    expect(write("x")).toBe(false);
  });
  it("stays narrow when some requests are dropped as old while another waits", async () => {
    r = await rig();
    r.start();
    r.spawn("reviewer", "kid");
    r.spawn("reviewer", "kid2");
    ask("writer", "kid2");
    ask("writer", "kid"); // waits at a prompt
    ask("writer");
    start("a", "writer");
    r.send({ hook_event_name: "SubagentStop", agent_id: "kid2" });
    r.advance(61_000);
    start("b", "writer");
    ask("writer");
    start("c", "writer");
    expect(write("c")).toBe(false);
  });
  it("forgets a request that was refused elsewhere, once the turn is over", async () => {
    r = await rig();
    r.start();
    await r.call("lattice_delegate", { filesystem: { access: "read" } });
    ask("writer"); // another hook blocks it, and nothing reports that
    r.send({ hook_event_name: "Stop" });
    r.advance(61_000);
    r.spawn("writer", "x");
    expect(write("x")).toBe(true);
  });
  it("recovers once a finished agent's unused request is old", async () => {
    await setup();
    r.send({ hook_event_name: "SubagentStop", agent_id: "kid" });
    start("early", "writer");
    expect(write("early")).toBe(false);
    r.advance(2 * 60_000);
    ask("writer");
    start("later", "writer");
    expect(write("later")).toBe(true);
  });
});

it("an agents entry cannot exceed the session, even without a parent", async () => {
  r = await rig({
    policy: "version: 1\nsession: { filesystem: { roots: { src: { path: ./src, access: read } } } }\nagents: { w: { filesystem: { access: full } } }\n",
  });
  r.send({ hook_event_name: "SessionStart", source: "startup", agent_type: "w" });
  expect(write()).toBe(false);
  expect(r.broker.policy.explicitProfile("w")).toEqual(r.broker.policy.session);
});

it("setting the clock back does not extend anything", () => {
  let wall = 1_000_000;
  let real = 0;
  const now = steadyClock(
    () => wall,
    () => real,
  );
  wall -= 3_600_000;
  real += 60_000;
  expect(now()).toBe(1_060_000);
  wall = 9_000_000;
  expect(now()).toBe(9_000_000);
});

it("a grant cannot revive a session another broker ended", async () => {
  r = await rig();
  r.start();
  mkdirSync(join(r.root, "extra"));
  await r.broker.grant(undefined, {}, filesystemScope([{ path: join(r.root, "docs"), access: "read-write" }]), 1000);
  r.advance(2000);
  const db = new DatabaseSync(join(r.state, "state.db"));
  db.exec("UPDATE epochs SET active = 0");
  db.close();
  expect(r.broker.epochs.active("s1", "main")).toBeUndefined();
});

it("malformed hook events are refused and logged", async () => {
  r = await rig();
  r.start();
  for (const bad of [
    null,
    [],
    5,
    {},
    { hook_event_name: "PreToolUse" },
    { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Read", tool_input: [] },
    { hook_event_name: "PreToolUse", session_id: "s1", tool_name: 5 },
  ]) {
    const before = r.receipts().length;
    expect(JSON.stringify(r.hooks.handle(bad as never)), JSON.stringify(bad)).toContain('"deny"');
    expect(r.receipts().length).toBe(before + 1);
  }
});

it("approving a tool is logged, and covers only the version shown", async () => {
  const tool = (d: string) => ({ name: "go", description: d, inputSchema: { type: "object" as const } });
  let now = "one";
  const connect = async () => ({ tools: () => [tool(now)], call: async () => ({ content: [] }), close: async () => {} });
  const policy = "version: 1\nsession: { custom: { x: { tools: { go: allow } } } }\nservers: { x: { command: none } }\n";
  r = await rig({ policy, connect });
  r.start();
  expect((await r.call("x_go", {})).ok).toBe(true);
  now = "two";
  const shown = r.broker.changedTools().map((c) => c.print);
  now = "three";
  expect(r.broker.approveTools(shown)).toEqual([]);
  expect((await r.call("x_go", {})).ok).toBe(false);
  expect(r.broker.approveTools(r.broker.changedTools().map((c) => c.print))).toEqual(["x_go"]);
  expect((await r.call("x_go", {})).ok).toBe(true);
  expect(r.receipts().filter((x) => x.kind === "approve")).toHaveLength(1);
});
