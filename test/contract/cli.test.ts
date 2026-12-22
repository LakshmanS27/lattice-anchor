import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { POLICY, project } from "../helpers.js";

const CLI = resolve("dist/cli/main.js");
const running: ChildProcess[] = [];
afterEach(() => {
  for (const p of running.splice(0)) p.kill("SIGKILL");
});

function setup(policy?: string) {
  const { root } = project(policy);
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "lattice-cli-")) };
  const lattice = (args: string[], extra: Record<string, string> = {}) => {
    const p = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
    return { code: p.status, out: p.stdout, err: p.stderr };
  };
  const serve = async () => {
    const p = spawn(process.execPath, [CLI, "serve"], { cwd: root, env, stdio: "pipe" });
    running.push(p);
    await new Promise<void>((ok, bad) => {
      p.stdout.on("data", (d) => String(d).includes("running at") && ok());
      p.once("exit", () => bad(new Error("serve stopped")));
    });
    return p;
  };
  return { root, env, lattice, serve, base: join(env.XDG_STATE_HOME, "lattice-anchor") };
}
const stop = (p: ChildProcess) =>
  new Promise((done) => {
    p.once("exit", done);
    p.kill("SIGINT");
  });

describe("command line", () => {
  it("init never overwrites, and its starter policy loads", () => {
    const s = setup();
    expect(s.lattice(["init"])).toMatchObject({ code: 1, err: expect.stringContaining("already exists") });
    rmSync(join(s.root, "lattice.yaml"));
    expect(s.lattice(["init"]).code).toBe(0);
    expect(s.lattice(["verify"])).toMatchObject({ code: 0, out: "No logs yet.\n" });
  });
  it("refuses flags and versions that would switch enforcement off", () => {
    const s = setup();
    for (const f of ["--settings", "--settings=x", "--bare", "--safe-mode", "--mcp-config"])
      expect(s.lattice(["run", "--", f, "x"]).err).toContain("cannot be used");
    const old = join(s.root, "old-claude");
    writeFileSync(old, "#!/bin/sh\necho 2.1.200\n");
    chmodSync(old, 0o755);
    expect(s.lattice(["run"], { LATTICE_CLAUDE: old }).err).toContain("or later is needed");
  });
  it("stops a host that connects without running the hooks, and keeps server credentials from it", () => {
    const s = setup(`${POLICY}servers: { github: { command: x, env: { T: $GH_SECRET, PATH: $PATH } } }\n`);
    const fake = join(s.root, "fake-claude");
    writeFileSync(
      fake,
      `#!/bin/sh\n[ "$1" = --version ] && echo 9.9.9 && exit\nenv > "${s.root}/seen.txt"\ncurl -s -o /dev/null -X POST -H "Authorization: Bearer $LATTICE_MCP_TOKEN" "$LATTICE_URL/mcp"\nexec sleep 20\n`,
    );
    chmodSync(fake, 0o755);
    const r = s.lattice(["run"], {
      LATTICE_CLAUDE: fake,
      LATTICE_HOOK_DEADLINE_MS: "300",
      GH_SECRET: "s3cret",
      CLAUDE_CODE_SIMPLE: "1",
      CLAUDE_CODE_SAFE_MODE: "1",
    });
    expect(r.err).toContain("not running lattice's hooks");
    const seen = readFileSync(join(s.root, "seen.txt"), "utf8");
    writeFileSync(fake, `#!/bin/sh\n[ "$1" = --version ] && echo 9.9.9 && exit\nexec sleep 20\n`);
    expect(s.lattice(["run"], { LATTICE_CLAUDE: fake, LATTICE_HOOK_DEADLINE_MS: "50" }).err).toContain("not running lattice's hooks");
    expect(seen).toContain("PATH=");
    expect(seen).not.toMatch(/CLAUDE_CODE_S|s3cret/);
  });
  it("serves other MCP clients over stdio, limited to their own entry", async () => {
    const s = setup();
    const broker = await s.serve();
    expect(s.lattice(["stdio", "--agent", "nobody"])).toMatchObject({ code: 1, err: expect.stringContaining("no agents.nobody") });
    const client = new Client({ name: "t", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [CLI, "stdio", "--agent", "reviewer"], cwd: s.root, env: s.env, stderr: "ignore" }),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("filesystem_read_text_file");
    expect(names).not.toContain("filesystem_write_file");
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return { ok: !r.isError, text: JSON.stringify(r.content) };
    };
    const root = /(h_[\w-]{22}): folder \\"src/.exec((await call("lattice_scope", {})).text)?.[1];
    expect(await call("filesystem_read_text_file", { root, path: "a.ts" })).toMatchObject({ ok: true, text: expect.stringContaining("alpha") });
    expect((await call("filesystem_write_file", { root, path: "a.ts", content: "x" })).ok).toBe(false);
    expect((await call("filesystem_read_text_file", { root, path: "../secret.txt" })).ok).toBe(false);
    expect(s.lattice(["status"]).out).toContain("reviewer");
    expect(s.lattice(["grant", "--root", "docs"]).err).toContain("no active session");
    expect(s.lattice(["approve-tools"]).out).toContain("No tools have changed");
    await client.close();
    await stop(broker);
    expect(s.lattice(["status"]).err).toContain("Nothing is running");
  });
  it("notices a missing log and a truncated one", async () => {
    const s = setup();
    for (let i = 0; i < 3; i++) await stop(await s.serve());
    const project = readdirSync(s.base)[0] as string;
    const dir = join(s.base, project, "receipts");
    const [, middle, last] = readdirSync(dir).sort() as [string, string, string];
    expect(s.lattice(["verify"]).code).toBe(0);
    const cp = join(s.root, "cp.json");
    writeFileSync(cp, s.lattice(["checkpoint"]).out);
    expect(s.lattice(["verify", "--checkpoint", cp]).code).toBe(0);
    const keep = readFileSync(join(dir, last), "utf8");
    writeFileSync(join(dir, last), `${keep.split("\n")[0]}\n`);
    expect(s.lattice(["verify"]).code).toBe(0); // documented: a cut tail needs a checkpoint
    expect(s.lattice(["verify", "--checkpoint", cp]).code).toBe(1);
    writeFileSync(join(dir, last), keep);
    rmSync(join(dir, middle));
    expect(s.lattice(["verify"])).toMatchObject({ code: 1, out: expect.stringContaining("missing") });
  }, 60_000);
  it("ignores a leftover broker file whose process ID now belongs to something else", () => {
    const s = setup();
    s.lattice(["verify"]);
    const dir = join(s.base, readdirSync(s.base)[0] as string, "brokers");
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, url: "http://127.0.0.1:1", admin: "x", started: "1" }));
    expect(s.lattice(["status"]).err).toContain("Nothing is running");
    expect(existsSync(join(dir, `${process.pid}.json`))).toBe(false);
  });
});
