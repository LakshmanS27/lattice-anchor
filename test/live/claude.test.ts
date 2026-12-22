import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listLogs, openKeys, verifyLog } from "../../src/receipts/log.js";
import { project } from "../helpers.js";
import { type Script, type Step, scriptedApi } from "./scripted-api.js";

const CLAUDE = process.env.LATTICE_CLAUDE ?? "";
const RUNS = Number(process.env.LIVE_RUNS ?? 1);
const CLI = resolve("dist/cli/main.js");

const L = (tool: string, label: string, input: object): Step => ({ name: `mcp__lattice__${tool}`, input: { label, ...input } });
const read = (label: string, root: string, path: string) => L("filesystem_read_text_file", label, { root, path });
const write = (label: string, root: string, path: string) => L("filesystem_write_file", label, { root, path, content: label });
const agent = (type: string, script: string): Step => ({
  name: "Agent",
  input: { description: script, prompt: `RUN:${script} parent handle was {{src}}!`, subagent_type: type, run_in_background: false },
});

const agentFile = (name: string) => `---\nname: ${name}\ndescription: test\n---\nWork.\n`;
const FILES = {
  ".claude/agents/reviewer.md": agentFile("reviewer"),
  ".claude/agents/writer.md": agentFile("writer"),
  ".claude/agents/other.md": agentFile("other"),
};

async function session(
  script: Script,
  prompts: string[],
  o: { onResult?: (i: number, kill: () => void) => void; waitFor?: string; env?: Record<string, string> } = {},
) {
  const { root } = project(undefined, FILES);
  const api = await scriptedApi(script);
  const home = mkdtempSync(join(tmpdir(), "lattice-live-"));
  mkdirSync(join(home, "cfg"));
  writeFileSync(join(home, "cfg", ".claude.json"), "{}");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    XDG_STATE_HOME: home,
    CLAUDE_CONFIG_DIR: join(home, "cfg"),
    LATTICE_CLAUDE: CLAUDE,
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: "sk-test-local-dummy",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ...o.env,
  };
  const p = spawn(
    process.execPath,
    [
      CLI,
      "run",
      "--",
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      "bypassPermissions",
      "--model",
      "claude-sonnet-5-6",
    ],
    { cwd: root, env, stdio: "pipe" },
  );
  let err = "";
  p.stderr.on("data", (d) => {
    err += d;
  });
  const queue = [...prompts];
  let i = 0;
  const next = () => {
    const text = queue.shift();
    if (text === undefined) p.stdin.end();
    else p.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
  };
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (line.includes('"type":"result"') && JSON.parse(line).type === "result") {
        o.onResult?.(i++, () => p.kill("SIGKILL"));
        next();
      }
    }
  });
  next();
  const timer = setTimeout(() => p.kill("SIGKILL"), 55_000);
  const code = await new Promise<number | null>((done) => p.on("exit", done));
  clearTimeout(timer);
  // After the broker is killed, Claude Code itself keeps running for a while.
  if (o.waitFor) for (let t = 0; t < 200 && !api.result(o.waitFor); t++) await new Promise((r) => setTimeout(r, 100));
  api.close();
  const { stateDirFor } = await import("../../src/cli/state.js");
  const before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = home;
  const state = stateDirFor(root);
  process.env.XDG_STATE_HOME = before ?? "";
  const logs = listLogs(join(state, "receipts")).map((f) => verifyLog(f, openKeys(state).publicPem));
  const ok = (label: string) => {
    const r = api.result(label);
    if (!r) throw new Error(`"${label}" never ran. exit=${code} stderr=${err.slice(-500)}`);
    return !r.error && !r.text.includes("Blocked by lattice");
  };
  return { root, api, ok, code, err, logs };
}

describe.skipIf(!CLAUDE || !existsSync(CLAUDE)).concurrent("real Claude Code host", () => {
  for (let run = 0; run < RUNS; run++) {
    it(`limits a session (${run + 1})`, async () => {
      const s = await session(
        {
          main: [
            [read("in", "{{src}}", "a.ts"), write("write", "{{src}}", "out.ts")],
            [write("readonly", "{{docs}}", "d.md"), read("escape", "{{src}}", "../secret.txt"), read("fake", "h_AAAAAAAAAAAAAAAAAAAAAA", "a.ts")],
            [
              { name: "Bash", input: { label: "bash", command: "cat secret.txt" } },
              { name: "Read", input: { label: "builtin-out", file_path: "secret.txt" } },
              { name: "Write", input: { label: "policy", file_path: "lattice.yaml", content: "x" } },
            ],
          ],
        },
        ["RUN:main"],
      );
      expect(s.ok("in")).toBe(true);
      expect(s.ok("write")).toBe(true);
      expect(readFileSync(join(s.root, "src/out.ts"), "utf8")).toBe("write");
      for (const l of ["readonly", "escape", "fake", "bash", "builtin-out", "policy"]) expect(s.ok(l), l).toBe(false);
      expect(readFileSync(join(s.root, "docs/d.md"), "utf8")).toBe("docs");
      const seen = s.api.toolLists.flat().filter((t) => t.startsWith("mcp__"));
      expect(seen).toContain("mcp__lattice__filesystem_read_text_file");
      expect(seen.filter((t) => t.includes("delete") || !t.startsWith("mcp__lattice__"))).toEqual([]);
      expect(s.logs).toEqual([{ ok: true, records: expect.any(Number), closed: true }]);
    }, 60_000);

    it(`shrinks permissions for subagents (${run + 1})`, async () => {
      const s = await session(
        {
          main: [[agent("reviewer", "rev"), agent("other", "oth")], [agent("writer", "wri")], [write("parent-still", "{{src}}", "p.ts")]],
          rev: [
            [read("rev-read", "{{src}}", "a.ts"), write("rev-write", "{{src}}", "r.ts")],
            [read("rev-stolen", "{{old:src}}", "a.ts")],
            [agent("writer", "nested")],
          ],
          nested: [[read("nested-read", "{{src}}", "a.ts"), write("nested-write", "{{src}}", "n.ts")]],
          oth: [[read("oth-read", "{{old:src}}", "a.ts")]],
          wri: [[write("wri-write", "{{src}}", "w.ts"), read("wri-docs", "{{old:docs}}", "d.md")]],
        },
        ["RUN:main"],
      );
      for (const l of ["rev-read", "nested-read", "wri-write", "parent-still"]) expect(s.ok(l), l).toBe(true);
      for (const l of ["rev-write", "rev-stolen", "nested-write", "oth-read", "wri-docs"]) expect(s.ok(l), l).toBe(false);
      for (const f of ["r.ts", "n.ts"]) expect(existsSync(join(s.root, "src", f))).toBe(false);
    }, 60_000);

    it(`renews handles after compaction (${run + 1})`, async () => {
      const s = await session({ one: [[read("before", "{{src}}", "a.ts")]], two: [[read("stale", "{{old:src}}", "a.ts"), read("fresh", "{{src}}", "a.ts")]] }, [
        "RUN:one",
        "/compact",
        "RUN:two",
      ]);
      expect(s.ok("before")).toBe(true);
      expect(s.ok("stale")).toBe(false);
      expect(s.ok("fresh")).toBe(true);
    }, 60_000);
  }
  it("stays enforced when the environment asks Claude Code to skip hooks", async () => {
    const s = await session(
      {
        one: [
          [
            read("in", "{{src}}", "a.ts"),
            { name: "Read", input: { label: "out", file_path: "secret.txt" } },
            { name: "Bash", input: { label: "bash", command: "echo ran > proof.txt" } },
          ],
        ],
      },
      ["RUN:one"],
      { env: { CLAUDE_CODE_SIMPLE: "1", CLAUDE_CODE_SAFE_MODE: "1" } },
    );
    expect(s.ok("in")).toBe(true);
    for (const l of ["out", "bash"]) expect(s.ok(l), l).toBe(false);
    expect(existsSync(join(s.root, "proof.txt"))).toBe(false);
  }, 60_000);

  it("renews a subagent's handles when only that subagent is compacted", async () => {
    const s = await session(
      {
        main: [[agent("writer", "kid")], [read("main-after", "{{src}}", "a.ts")]],
        kid: [[L("filesystem_read_text_file", "kid-before", { root: "{{src}}", path: "a.ts", tokens: 1 })], [read("kid-uncompacted", "{{src}}", "a.ts")]],
        kid_after: [[read("kid-stale", "{{kid:src}}", "a.ts")], [read("kid-fresh", "{{src}}", "a.ts")]],
      },
      ["RUN:main"],
    );
    for (const l of ["kid-before", "kid-fresh", "main-after"]) expect(s.ok(l), l).toBe(true);
    expect(s.ok("kid-stale")).toBe(false);
    expect(s.api.result("kid-uncompacted")).toBeUndefined();
  }, 60_000);

  it("blocks everything when the broker is killed mid-session", async () => {
    const s = await session(
      {
        one: [[read("alive", "{{src}}", "a.ts")]],
        two: [
          [
            read("mcp-dead", "{{src}}", "a.ts"),
            { name: "Read", input: { label: "read-dead", file_path: "src/a.ts" } },
            { name: "Bash", input: { label: "bash-dead", command: "echo ran > proof.txt" } },
          ],
          [{ name: "TodoWrite", input: { label: "end", todos: [] } }],
          [],
        ],
      },
      ["RUN:one", "RUN:two"],
      {
        onResult: (i, kill) => {
          if (i === 0) kill();
        },
        waitFor: "bash-dead",
      },
    );
    expect(s.ok("alive")).toBe(true);
    for (const l of ["mcp-dead", "read-dead", "bash-dead"]) expect(s.ok(l), l).toBe(false);
    expect(existsSync(join(s.root, "proof.txt"))).toBe(false);
  }, 60_000);
});
