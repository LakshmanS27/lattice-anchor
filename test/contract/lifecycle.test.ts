import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyLog } from "../../src/receipts/log.js";
import { type Rig, rig } from "../helpers.js";

let r: Rig;
beforeEach(async () => {
  r = await rig();
  r.start();
});
afterEach(() => r.broker.close());

describe("moment 1: a limited session", () => {
  it("reads and writes inside its folders through the real filesystem server", async () => {
    const { src, docs } = r.handles() as Record<string, string>;
    expect(await r.call("filesystem_read_text_file", { root: src, path: "a.ts" })).toMatchObject({ ok: true, text: expect.stringContaining("alpha") });
    expect((await r.call("filesystem_write_file", { root: src, path: "new/../n.ts", content: "x" })).ok).toBe(false);
    expect((await r.call("filesystem_write_file", { root: src, path: "n.ts", content: "new" })).ok).toBe(true);
    expect(readFileSync(join(r.root, "src/n.ts"), "utf8")).toBe("new");
    expect((await r.call("filesystem_read_text_file", { root: docs, path: "d.md" })).ok).toBe(true);
    expect((await r.call("filesystem_write_file", { root: docs, path: "d.md", content: "x" })).ok).toBe(false);
  });
  it("lists only granted tools, with no absolute path arguments, in a stable order", () => {
    const list = r.broker.listTools({ kind: "session" });
    const names = list.map((t) => t.name);
    expect(names).toContain("filesystem_write_file");
    expect(names).not.toContain("filesystem_delete_file");
    expect(names).not.toContain("filesystem_list_allowed_directories");
    expect(JSON.stringify(list)).toBe(JSON.stringify(r.broker.listTools({ kind: "session" })));
    expect(JSON.stringify(list)).not.toContain(r.root);
  });
  it("applies the same limits to built-in tools", () => {
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }).allowed).toBe(true);
    expect(r.pre("Read", { file_path: join(r.root, "secret.txt") }).allowed).toBe(false);
    expect(r.pre("Edit", { file_path: join(r.root, "docs/d.md") }).allowed).toBe(false);
    expect(r.pre("Bash", { command: "ls" }).allowed).toBe(false);
    expect(r.pre("WebFetch", { url: "https://example.com" }).allowed).toBe(false);
    expect(r.pre("BrandNewTool", {}).allowed).toBe(false);
    expect(r.pre("mcp__other__thing", {}).allowed).toBe(false);
    expect(r.pre("Grep", { pattern: "x" }).allowed).toBe(false);
    expect(r.pre("Grep", { pattern: "x", path: join(r.root, "src") }).allowed).toBe(true);
  });
});

describe("moment 2: subagents only get less", () => {
  it("gives a reviewer read-only access with its own handles", async () => {
    const parent = r.handles() as Record<string, string>;
    r.spawn("reviewer", "kid");
    const kid = r.handles("kid") as Record<string, string>;
    expect(Object.keys(kid).sort()).toEqual(["docs", "src"]);
    expect(kid.src).not.toBe(parent.src);
    expect((await r.call("filesystem_read_text_file", { root: kid.src, path: "a.ts" }, "kid")).ok).toBe(true);
    expect((await r.call("filesystem_write_file", { root: kid.src, path: "a.ts", content: "x" }, "kid")).ok).toBe(false);
    expect((await r.call("filesystem_read_text_file", { root: parent.src, path: "a.ts" }, "kid")).text).toContain("unknown_handle");
    expect(r.pre("Edit", { file_path: join(r.root, "src/a.ts") }, "kid").allowed).toBe(false);
  });
  it("never lets a grandchild exceed its parent, even if its type allows more", () => {
    r.spawn("reviewer", "kid");
    r.spawn("writer", "grandkid", "kid");
    expect(Object.keys(r.handles("grandkid"))).toEqual(["src"]);
    expect(r.pre("Write", { file_path: join(r.root, "src/z.ts") }, "grandkid").allowed).toBe(false);
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }, "grandkid").allowed).toBe(true);
  });
  it("gives nothing to unlisted types, unannounced agents and agents with no known parent", () => {
    r.spawn("Explore", "e");
    expect(r.handles("e")).toEqual({});
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }, "ghost").allowed).toBe(false);
    r.send({ hook_event_name: "SubagentStart", agent_id: "orphan", agent_type: "reviewer", session_id: "s1" });
    expect(r.handles("orphan")).toEqual({});
  });
  it("uses the intersection when several parents could have spawned the child", () => {
    r.spawn("reviewer", "kid");
    r.pre("Agent", { subagent_type: "writer", prompt: "x" });
    r.pre("Agent", { subagent_type: "writer", prompt: "x" }, "kid");
    r.send({ hook_event_name: "SubagentStart", agent_id: "w", agent_type: "writer" });
    expect(r.pre("Write", { file_path: join(r.root, "src/z.ts") }, "w").allowed).toBe(false);
  });
  it("matches each child to its own parent when starts are clear, even while parents still run", () => {
    r.spawn("writer", "kid");
    r.spawn("reviewer", "side");
    r.spawn("writer", "grandkid", "kid");
    expect(r.broker.epochs.active("s1", "grandkid")?.parents).toEqual(["kid"]);
    expect(r.pre("Write", { file_path: join(r.root, "src/z.ts") }, "grandkid").allowed).toBe(true);
  });
  it("lets a parent ask for less, and refuses asking for more", async () => {
    expect((await r.call("lattice_delegate", { filesystem: { roots: ["docs"], access: "read" } })).ok).toBe(true);
    r.spawn("reviewer", "kid");
    expect(Object.keys(r.handles("kid"))).toEqual(["docs"]);
    expect((await r.call("lattice_delegate", { filesystem: { roots: ["docs"], access: "read-write" } })).ok).toBe(false);
    expect((await r.call("lattice_delegate", { filesystem: { roots: ["nope"] } })).ok).toBe(false);
  });
  it("revokes a child when it or its parent stops, and restores no more on resume", () => {
    r.spawn("reviewer", "kid");
    r.spawn("reviewer", "grandkid", "kid");
    r.send({ hook_event_name: "SubagentStop", agent_id: "kid" });
    expect(r.handles("kid")).toEqual({});
    expect(r.handles("grandkid")).toEqual({});
    r.send({ hook_event_name: "SubagentStart", agent_id: "kid", agent_type: "writer" });
    expect(r.pre("Read", { file_path: join(r.root, "docs/d.md") }, "kid").allowed).toBe(true);
    expect(r.pre("Write", { file_path: join(r.root, "src/z.ts") }, "kid").allowed).toBe(false);
  });
});

describe("moment 3: compaction", () => {
  it("ends old handles, tells the agent its limits, and keeps subagents working", async () => {
    r.spawn("reviewer", "kid");
    const before = r.handles() as Record<string, string>;
    const kid = r.handles("kid") as Record<string, string>;
    const out = r.start("compact");
    const after = r.handles() as Record<string, string>;
    expect(out.hookSpecificOutput?.additionalContext).toContain(after.src);
    expect((await r.call("filesystem_read_text_file", { root: before.src, path: "a.ts" })).text).toContain("lattice_scope");
    expect((await r.call("filesystem_read_text_file", { root: after.src, path: "a.ts" })).ok).toBe(true);
    expect((await r.call("filesystem_read_text_file", { root: kid.src, path: "a.ts" }, "kid")).ok).toBe(true);
  });
  it("replaces only a subagent's handles when the subagent compacts", () => {
    r.spawn("reviewer", "kid");
    const main = r.handles();
    const kid = r.handles("kid");
    r.send({ hook_event_name: "PostCompact", agent_id: "kid" });
    expect(r.handles()).toEqual(main);
    expect(r.handles("kid")).not.toEqual(kid);
    expect(Object.keys(r.handles("kid"))).toEqual(Object.keys(kid));
  });
  it("refuses a call that was approved before compaction but arrives after", async () => {
    const input = { root: (r.handles() as Record<string, string>).src, path: "a.ts" };
    const p = r.pre("mcp__lattice__filesystem_read_text_file", input);
    r.start("compact");
    expect((await r.broker.callTool({ kind: "session" }, "filesystem_read_text_file", input, p.id)).isError).toBe(true);
  });
});

describe("compaction with drop", () => {
  it("removes permissions for good, for running children and after resume too", async () => {
    const d = await rig({
      policy: `version: 1\nsession: { filesystem: { roots: { src: { path: ./src, access: read-write } } } }\nagents: { writer: inherit }\non_compact: { drop: ["filesystem.write_file"] }\n`,
    });
    d.start();
    d.spawn("writer", "w");
    const w = { file_path: join(d.root, "src/z.ts") };
    expect(d.pre("Write", w, "w").allowed).toBe(true);
    d.start("compact");
    expect(d.pre("Write", w).allowed).toBe(false);
    expect(d.pre("Write", w, "w").allowed).toBe(false);
    d.start("resume");
    expect(d.pre("Write", w).allowed).toBe(false);
    d.start("fork", "forked");
    expect(d.handles("main", "forked")).not.toEqual({});
    expect(d.broker.epochs.active("forked", "main")?.scope.tools["filesystem.write_file"]).toBeUndefined();
    await d.broker.close();
  });
});

describe("grants by the user", () => {
  it("add access, then end on time for children as well", async () => {
    const { filesystemScope } = await import("../../src/adapters/filesystem.js");
    const roots = [{ path: r.root, access: "read" as const }];
    const read = { file_path: join(r.root, "secret.txt") };
    expect(r.pre("Read", read).allowed).toBe(false);
    await r.broker.grant(undefined, { roots }, filesystemScope(roots), 60_000);
    expect(r.pre("Read", read).allowed).toBe(true);
    const h = Object.entries(r.handles()).find(([v]) => v === r.root)?.[1];
    expect((await r.call("filesystem_read_text_file", { root: h, path: "secret.txt" })).ok).toBe(true);
    r.advance(61_000);
    expect(r.pre("Read", read).allowed).toBe(false);
    await r.broker.grant(undefined, { roots }, filesystemScope(roots), 60_000);
    r.start("compact");
    expect(r.pre("Read", read).allowed).toBe(false);
  });
});

describe("records", () => {
  it("log every decision without raw arguments, and verify", async () => {
    const { src } = r.handles() as Record<string, string>;
    await r.call("filesystem_write_file", { root: src, path: "zebra-name.ts", content: "zebra-content" });
    r.pre("Read", { file_path: "/etc/zebra" });
    const log = r.rawLog();
    for (const s of ["zebra", src as string, r.root, "SECRET"]) expect(log).not.toContain(s);
    const kinds = r.receipts().map((x) => `${x.kind}:${x.decision ?? x.reason}`);
    expect(kinds).toContain("decision:allow");
    expect(kinds).toContain("outcome:ok");
    expect(kinds).toContain("decision:deny");
    expect(verifyLog(r.broker.receipts.file, r.broker.keys.publicPem).ok).toBe(true);
  });
  it("refuse everything once the log cannot be written", () => {
    r.broker.receipts.append = () => {
      throw new Error("disk full");
    };
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }).reason).toContain("broker_halted");
  });
});

it("a restart cannot revive an old handle", async () => {
  const old = r.handles() as Record<string, string>;
  const at = { root: r.root, state: r.state };
  await r.broker.close();
  r = await rig({ at });
  r.start("resume");
  expect((await r.call("filesystem_read_text_file", { root: old.src, path: "a.ts" })).text).toContain("unknown_handle");
});
