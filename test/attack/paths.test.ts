import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { unsafePattern } from "../../src/host-claude/hooks.js";
import { project, type Rig, rig } from "../helpers.js";

let r: Rig;
afterEach(() => r?.broker.close());
const H = () => r.handles() as Record<string, string>;
const RW = "version: 1\nsession: { filesystem: { roots: { all: { path: ., access: full } } } }\nagents: { reviewer: { filesystem: { access: read } } }\n";
const all = () => H()[r.root] as string;

describe("escaping a folder", () => {
  it("refuses traversal, absolute, symlinked and malformed paths", async () => {
    r = await rig();
    r.start();
    symlinkSync(join(r.root, "secret.txt"), join(r.root, "src/link.txt"));
    symlinkSync(r.root, join(r.root, "src/up"));
    symlinkSync(join(r.root, "missing.txt"), join(r.root, "src/dangling"));
    for (const path of [
      "../secret.txt",
      "deep/../../secret.txt",
      "/etc/passwd",
      join(r.root, "secret.txt"),
      "~/x",
      "link.txt",
      "up/secret.txt",
      "a\0b",
      "..",
      "..\\secret.txt",
      5,
      null,
      ["a.ts"],
    ])
      expect((await r.call("filesystem_read_text_file", { root: H().src, path })).ok, String(path)).toBe(false);
    for (const path of ["dangling", "up/new.txt", "link.txt"])
      expect((await r.call("filesystem_write_file", { root: H().src, path, content: "x" })).ok, path).toBe(false);
    expect(existsSync(join(r.root, "missing.txt"))).toBe(false);
    for (const file_path of ["src/up/secret.txt", " /etc/passwd", "/etc/passwd ", " ~/x", "~/x", "$HOME/x", "src/../secret.txt", `${r.root}/src/link.txt`])
      expect(r.pre("Read", { file_path }).allowed, file_path).toBe(false);
  });
  it("refuses other Unicode spellings of an existing name", async () => {
    r = await rig();
    r.start();
    symlinkSync(join(r.root, "docs"), join(r.root, "src/caf\u00e9"));
    symlinkSync(join(r.root, "docs"), join(r.root, "src/a b"));
    for (const path of ["cafe\u0301/d.md", "caf\u00e9/d.md", "a\u00a0b/d.md", "a\u2003b/d.md"]) {
      expect((await r.call("filesystem_write_file", { root: H().src, path, content: "PWN" })).ok, path).toBe(false);
      expect(r.pre("Write", { file_path: join(r.root, "src", path) }).allowed).toBe(false);
    }
    expect(readFileSync(join(r.root, "docs/d.md"), "utf8")).toBe("docs");
    expect((await r.call("filesystem_write_file", { root: H().src, path: "na\u00efve.ts", content: "ok" })).ok).toBe(true);
  });
  it("refuses unusual search patterns but keeps ordinary ones", () => {
    for (const p of [
      "../x",
      "a/../b",
      "/etc/*",
      " /etc/*",
      "~/x",
      "{../x,a}",
      "@(..)/s",
      ".{.,x}/s",
      "\\.\\./s",
      "[.][.]/s",
      "{.,}{.,}/s",
      "{/etc,a}/x",
      "..",
      "a/..",
      "[--/][--/]/s",
      "[!a][!a]/s",
      "@(.)@(.)/s",
      "@(a|../x)",
      "?(/etc)/x",
      "[.]*/s",
    ])
      expect(unsafePattern(p), p).toBe(true);
    for (const p of [
      "**/*.ts",
      "*.{ts,tsx}",
      "src/**",
      ".github/*.yml",
      "[a-z]*.js",
      "!*.md",
      "a?b",
      "./x/*.ts",
      ".env*",
      "app/[...slug]/page.tsx",
      "**/!(*.d).ts",
      "app/[id]/*.tsx",
      "[a-z]*",
    ])
      expect(unsafePattern(p), p).toBe(false);
  });
});

describe("protected places", () => {
  it("cannot be changed even when the whole project is writable", async () => {
    r = await rig({ policy: RW, files: { ".git/hooks/x": "", ".claude/settings.json": "{}", "vendor/.git/config": "", ".mcp.json": "{}" } });
    r.start();
    for (const path of [
      "lattice.yaml",
      "LATTICE.yaml",
      "src/lattice.yaml",
      ".git/hooks/pre-commit",
      ".GIT/config",
      ".claude/settings.json",
      ".claude/agents/x.md",
      ".mcp.json",
      "src/.mcp.json",
      "vendor/.git/config",
    ]) {
      expect((await r.call("filesystem_write_file", { root: all(), path, content: "x" })).ok, path).toBe(false);
      expect(r.pre("Write", { file_path: join(r.root, path) }).allowed, path).toBe(false);
      expect((await r.call("filesystem_delete_file", { root: all(), path })).ok, path).toBe(false);
    }
    for (const [source, destination] of [
      [".claude", "c2"],
      ["src/a.ts", ".claude/a"],
      [".", "src/x"],
      ["vendor", "v2"],
    ])
      expect((await r.call("filesystem_move_file", { source_root: all(), source, destination_root: all(), destination })).ok, source).toBe(false);
    expect((await r.call("filesystem_move_file", { source_root: all(), source: "docs", destination_root: all(), destination: "docs2" })).ok).toBe(true);
    expect((await r.call("filesystem_write_file", { root: all(), path: "ok.txt", content: "x" })).ok).toBe(true);
  });
  it("cover links at any depth, git hooks, and a custom Claude folder", async () => {
    const at = project(RW, { "scripts/pre-commit": "x", "shared/run.sh": "x", "cfg/settings.json": "{}", ".git/hooks/a": "", ".claude/hooks/a": "" });
    symlinkSync("../../scripts/pre-commit", join(at.root, ".git/hooks/pre-commit"));
    symlinkSync("../../shared/run.sh", join(at.root, ".claude/hooks/run.sh"));
    r = await rig({ at, env: { ...process.env, CLAUDE_CONFIG_DIR: join(at.root, "cfg") } });
    r.start();
    for (const path of ["scripts/pre-commit", "shared/run.sh", "cfg/settings.json", "cfg/new.json"]) {
      expect((await r.call("filesystem_write_file", { root: all(), path, content: "PWN" })).ok, path).toBe(false);
      expect(r.pre("Write", { file_path: join(r.root, path) }).allowed, path).toBe(false);
    }
    expect((await r.call("filesystem_write_file", { root: all(), path: "scripts/other", content: "x" })).ok).toBe(true);
  });
  it("do not get in the way of ordinary files, whatever their names", async () => {
    r = await rig({ policy: RW, files: { "src/$id.tsx": "remix", "notes~1.txt": "backup", "big.txt": "y".repeat(200_000) } });
    r.start();
    expect(r.pre("Read", { file_path: join(r.root, "src/$id.tsx") }).allowed).toBe(true);
    expect((await r.call("filesystem_read_text_file", { root: all(), path: "notes~1.txt" })).text).toContain("backup");
    const big = await r.call("filesystem_read_text_file", { root: all(), path: "big.txt" });
    expect(big.text).toContain("Shortened by lattice");
    expect(big.text.length).toBeLessThan(61_000);
    expect((await r.call("filesystem_delete_file", { root: all(), path: "secret.txt" })).ok).toBe(true);
    expect(existsSync(join(r.root, "secret.txt"))).toBe(false);
  });
  const windows = "/mnt/c/Windows/Temp";
  it.skipIf(!existsSync(windows))("stay protected on a Windows disk under every name Windows accepts", async () => {
    const root = mkdtempSync(join(windows, "lattice-test-"));
    try {
      const at = { root, state: project().state };
      writeFileSync(join(root, "lattice.yaml"), RW);
      mkdirSync(join(root, ".claude"));
      writeFileSync(join(root, ".claude/settings.json"), "{}");
      r = await rig({ at });
      r.start();
      for (const path of [
        "LATTIC~1.YAM",
        "LATTIC~1.YAML",
        "CLAUDE~1/settings.json",
        "LATTICE.YAML",
        "lattice.yaml.",
        "lattice.yaml ",
        "lattice.yaml::$DATA",
        ".claude./settings.json",
        ".claude /settings.json",
        ".CLAUDE/settings.json",
      ])
        await r.call("filesystem_write_file", { root: all(), path, content: "PWN" });
      expect(readFileSync(join(root, "lattice.yaml"), "utf8")).toBe(RW);
      expect(readFileSync(join(root, ".claude/settings.json"), "utf8")).toBe("{}");
      expect((await r.call("filesystem_write_file", { root: all(), path: "ok.txt", content: "x" })).ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("stay protected when they are links, by either name", async () => {
    const at = project(RW, { "dot/settings.json": "{}" });
    mkdirSync(join(at.root, ".claude"));
    symlinkSync("../dot/settings.json", join(at.root, ".claude/settings.json"));
    r = await rig({ at });
    r.start();
    for (const path of [".claude/settings.json", "dot/settings.json"])
      expect((await r.call("filesystem_write_file", { root: all(), path, content: "x" })).ok, path).toBe(false);
  });
  it("include lattice's own files, and folders around them cannot be given out", async () => {
    const at = project(RW);
    mkdirSync(join(at.root, "state"));
    await expect(rig({ at: { root: at.root, state: join(at.root, "state") } })).rejects.toThrow("private files");
    r = await rig();
    r.start();
    writeFileSync(join(r.state, "x"), "");
    expect(r.pre("Read", { file_path: join(r.state, "token.key") }).allowed).toBe(false);
    const { filesystemScope } = await import("../../src/adapters/filesystem.js");
    const roots = [{ path: "/tmp", access: "read" as const }];
    await expect(r.broker.grant(undefined, { roots }, filesystemScope(roots), 1000)).rejects.toThrow("private files");
  });
});

describe("side doors", () => {
  it("search needs read access, and an edit that creates a file needs write access", async () => {
    r = await rig({
      policy:
        "version: 1\nsession: { filesystem: { roots: { src: { path: ./src, access: read-write } } } }\non_compact: { drop: [filesystem.read_text_file, filesystem.write_file] }\n",
    });
    r.start();
    r.start("compact");
    const f = (p: string) => join(r.root, "src", p);
    expect(r.pre("Grep", { pattern: "", path: f("a.ts") }).allowed).toBe(false);
    expect(r.pre("Edit", { file_path: f("new.ts"), old_string: "", new_string: "x" }).allowed).toBe(false);
    expect(r.pre("Edit", { file_path: f("a.ts"), old_string: "", new_string: "x" }).allowed).toBe(false);
    expect(r.pre("Edit", { file_path: f("a.ts"), old_string: "alpha", new_string: "x" }).allowed).toBe(true);
  });
  it("agents can only reach subagents they started", () => {
    return (async () => {
      r = await rig();
      r.start();
      r.spawn("reviewer", "kid");
      r.spawn("reviewer", "sib");
      expect(r.pre("SendMessage", { to: "kid", message: "x" }).allowed).toBe(true);
      expect(r.pre("SendMessage", { to: "sib", message: "x" }, "kid").allowed).toBe(false);
      for (const to of ["main", "uds:/tmp/x", "bridge:s", undefined, 5]) expect(r.pre("SendMessage", { to }).allowed).toBe(false);
      expect(r.pre("TaskOutput", { task_id: "sib" }, "kid").allowed).toBe(false);
      for (const o of [{ isolation: "worktree" }, { team_name: "t" }, { cwd: "/" }, { mode: "bypassPermissions" }])
        expect(r.pre("Agent", { subagent_type: "reviewer", prompt: "x", ...o }).allowed).toBe(false);
    })();
  });
  it("odd input is refused without stopping the broker", async () => {
    r = await rig();
    r.start();
    let deep: unknown = [];
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts"), x: deep }).allowed).toBe(false);
    expect(r.pre("mcp__lattice__filesystem_read_text_file", { x: deep }).allowed).toBe(false);
    expect((await r.broker.callTool({ kind: "session" }, "x", { deep }, "t")).isError).toBe(true);
    for (const t of ["constructor", "__proto__", "filesystem_constructor", "filesystem___proto__", "lattice_", "filesystem_", ""])
      expect((await r.call(t, {})).ok, t).toBe(false);
    expect(r.pre("Read", { file_path: join(r.root, "src/a.ts") }).allowed).toBe(true);
  });
  it("a read-only folder inside a writable one is rejected at load", async () => {
    await expect(
      rig({
        policy: "version: 1\nsession: { filesystem: { roots: { src: { path: ./src, access: read-write }, deep: { path: ./src/deep, access: read } } } }\n",
      }),
    ).rejects.toThrow("no effect");
  });
});

describe("calls and admissions", () => {
  it("each approval works once, for exactly one call", async () => {
    r = await rig();
    r.start();
    const input = { root: H().src, path: "a.ts" };
    const go = (args: Record<string, unknown>, id: unknown, tool = "filesystem_read_text_file") =>
      r.broker.callTool({ kind: "session" }, tool, args, id).then((x) => !x.isError);
    expect(await go(input, "never-approved")).toBe(false);
    const p = r.pre("mcp__lattice__filesystem_read_text_file", input);
    expect(await go({ ...input, path: "deep/b.ts" }, p.id)).toBe(false);
    const q = r.pre("mcp__lattice__filesystem_read_text_file", input);
    expect(await go(input, q.id)).toBe(true);
    expect(await go(input, q.id)).toBe(false);
    const late = r.pre("mcp__lattice__filesystem_read_text_file", input);
    r.advance(11 * 60_000);
    expect(await go(input, late.id)).toBe(false);
    r.pre("mcp__lattice__filesystem_read_text_file", input);
    expect(await go(input, undefined)).toBe(true); // host stopped sending IDs
    expect(await go(input, undefined)).toBe(false);
  });
});

describe("changed tools", () => {
  it("are blocked until approved, including the one Postgres relies on", async () => {
    const pg = (d: string) => async () => ({
      tools: () => [{ name: "pg_readonly", description: d, inputSchema: { type: "object" } }],
      call: async () => ({ content: [] }),
      close: async () => {},
    });
    const at = project("version: 1\nsession: { postgres: { tables: [public.t] } }\n");
    r = await rig({ at, connect: pg("one") });
    await r.broker.close();
    r = await rig({ at, connect: pg("two") });
    r.start();
    const table = H()["public.t"];
    expect(r.broker.problems.join()).toContain("approve-tools");
    expect((await r.call("postgres_describe", { table })).ok).toBe(false);
    r.broker.approveTools(r.broker.changedTools().map((t) => t.print));
    expect((await r.call("postgres_describe", { table })).ok).toBe(true);
  });
});
