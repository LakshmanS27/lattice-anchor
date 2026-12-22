#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { conflictingFlag, launchClaude, MIN_CLAUDE, versionOk } from "../host-claude/launch.js";
import { loadPolicy, type Policy, PolicyError } from "../policy/policy.js";
import { checkpointValid, listLogs, makeCheckpoint, openKeys, verifyFolder } from "../receipts/log.js";
import { announce, type BrokerInfo, findPolicy, POLICY_FILE, runningBrokers, stateDirFor } from "./state.js";

const HELP = `lattice: permissions for coding agents that can only shrink

  lattice init                     Create a starter ${POLICY_FILE}
  lattice run [-- claude options]  Start Claude Code with the policy enforced
  lattice doctor                   Check the setup and list what is not protected
  lattice status                   Show running agents and what each can use
  lattice grant --root <dir>[:read|read-write|full] [--table s.t] [--repo o/r] [--minutes 30]
                                   Temporarily give the current session more
  lattice approve-tools [--yes]    Show tools that changed since first seen, and accept them
  lattice verify [--checkpoint f]  Check the receipt logs
  lattice checkpoint               Print a signed checkpoint to keep somewhere else
  lattice serve                    Run the broker alone, for other MCP clients
  lattice stdio --agent <name>     Connect another MCP client over stdio (needs "serve" or "run")
`;

const STARTER = `# What agents in this project may use. Agents cannot change this file.
version: 1
shell: deny          # "allow-unsafe" turns shell commands on. Lattice cannot limit what they do.
web: deny
session:
  ttl: 8h
  filesystem:
    roots:
      project: { path: ., access: read }
    # Add writable folders like this:
    #   src: { path: ./src, access: read-write }
agents:
  "*": { filesystem: { access: read } }   # every subagent, unless named here
on_compact:
  drop: []           # for example ["filesystem.write_file"]
`;

class UserError extends Error {}
const say = (s: string) => process.stdout.write(`${s}\n`);

function policyOrFail(): { policy: Policy; stateDir: string } {
  const path = findPolicy();
  if (!path) throw new UserError(`No ${POLICY_FILE} here or in any parent folder. Run: lattice init`);
  const policy = loadPolicy(path);
  return { policy, stateDir: stateDirFor(policy.projectRoot) };
}

async function admin(info: BrokerInfo, action: string, body: object = {}): Promise<Record<string, never>> {
  const r = await fetch(`${info.url}/admin/${action}`, { method: "POST", headers: { authorization: `Bearer ${info.admin}` }, body: JSON.stringify(body) });
  const out = await r.json();
  if (!r.ok) throw new UserError(out.error);
  return out;
}

function oneBroker(stateDir: string): BrokerInfo {
  const all = runningBrokers(stateDir);
  if (!all.length) throw new UserError('Nothing is running for this project. Start it with "lattice run" or "lattice serve".');
  if (all.length > 1) throw new UserError(`Several sessions are running for this project (${all.map((b) => b.pid).join(", ")}). Close all but one first.`);
  return all[0] as BrokerInfo;
}

async function startBroker() {
  const { policy, stateDir } = policyOrFail();
  const { Broker } = await import("../proxy/broker.js");
  const { serve } = await import("../proxy/http.js");
  const broker = await Broker.open({ policy, stateDir });
  const running = await serve(broker);
  const withdraw = announce(stateDir, { pid: process.pid, url: running.url, admin: running.secrets.admin });
  for (const p of broker.problems) process.stderr.write(`lattice: ${p}\n`);
  if (policy.file.shell === "allow-unsafe")
    process.stderr.write("lattice: WARNING: shell is allow-unsafe. An agent can bypass every limit using shell commands.\n");
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    withdraw();
    await running.close();
    await broker.close();
  };
  return { policy, stateDir, broker, running, stop };
}

async function run(args: string[]): Promise<number> {
  const claude = process.env.LATTICE_CLAUDE ?? "claude";
  const passed = args[0] === "--" ? args.slice(1) : args;
  const bad = conflictingFlag(passed);
  if (bad) throw new UserError(`${bad} cannot be used with lattice, because it would replace the settings that enforce the policy.`);
  let version: string;
  try {
    version = execFileSync(claude, ["--version"], { encoding: "utf8" });
  } catch {
    throw new UserError("Claude Code was not found. Install it, or set LATTICE_CLAUDE to its path.");
  }
  if (!versionOk(version)) throw new UserError(`Claude Code ${MIN_CLAUDE.join(".")} or later is needed. Older versions let calls through when a hook fails.`);
  const b = await startBroker();
  try {
    return await supervise(b, claude, passed);
  } finally {
    await b.stop();
  }
}

const HOOK_DEADLINE = 20_000;

async function supervise(b: Awaited<ReturnType<typeof startBroker>>, claude: string, passed: string[]): Promise<number> {
  const child = launchClaude({
    claude,
    args: passed,
    running: b.running,
    policy: b.policy,
    stateDir: b.stateDir,
    cli: fileURLToPath(import.meta.url),
    env: process.env,
  });
  // Ctrl+C belongs to Claude Code. Leave when it does.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  // Managed settings can switch hooks off. Built-in tools would then be unlimited, so stop.
  const timers: NodeJS.Timeout[] = [];
  const checkIn = (ms: number) =>
    timers.push(
      setTimeout(() => {
        if (b.broker.hooksSeen) return;
        process.stderr.write(
          "\nlattice: Claude Code is not running lattice's hooks, so nothing would be limited. It was stopped. If you were still signing in or answering a first-run question, run it again. Otherwise check for managed settings that disable hooks.\n",
        );
        child.kill("SIGTERM");
      }, ms),
    );
  const deadline = Number(process.env.LATTICE_HOOK_DEADLINE_MS) || HOOK_DEADLINE;
  checkIn(deadline * 15); // it may wait for a sign-in or trust question first
  b.broker.onHostConnected = () => {
    b.broker.onHostConnected = () => {};
    checkIn(deadline);
  };
  try {
    return await new Promise<number>((done) => {
      child.once("exit", (c) => done(c ?? 1));
      child.once("error", () => done(1));
    });
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}

async function hook(): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const r = await fetch(`${process.env.LATTICE_URL}/hook`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.LATTICE_HOOK_TOKEN}` },
    body: Buffer.concat(chunks),
  });
  if (!r.ok) throw new Error("hook refused");
  process.stdout.write(await r.text());
  return 0;
}

async function stdio(agent: string): Promise<void> {
  const { stateDir } = policyOrFail();
  const info = oneBroker(stateDir);
  const { token } = await admin(info, "credential", { agent });
  const [{ Client, StreamableHTTPClientTransport }, { serveStdio }, { mcpServer }] = await Promise.all([
    import("@modelcontextprotocol/client"),
    import("@modelcontextprotocol/server/stdio"),
    import("../proxy/http.js"),
  ]);
  const client = new Client({ name: "lattice-stdio", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${info.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const tools = async () => (await client.listTools()).tools;
  let list = await tools();
  serveStdio(() =>
    mcpServer(
      { kind: "session" },
      {
        listTools: () => {
          void tools().then(
            (t) => {
              list = t;
            },
            () => {},
          );
          return list as never;
        },
        callTool: async (_p, name, args, _id, signal) =>
          (await client.callTool({ name, arguments: args }, { timeout: 600_000, ...(signal ? { signal } : {}) })) as never,
      },
    ),
  );
  process.stdin.once("end", () => process.exit(0));
}

function doctor(): number {
  let bad = 0;
  const ok = (m: string) => say(`  ok    ${m}`);
  const warn = (m: string) => say(`  note  ${m}`);
  const fail = (m: string) => {
    bad++;
    say(`  FAIL  ${m}`);
  };
  if (process.platform === "win32") fail("Native Windows is not supported. Use WSL.");
  const [major = 0] = process.versions.node.split(".").map(Number);
  major >= 24 ? ok(`Node ${process.versions.node}`) : fail(`Node ${process.versions.node}: version 24 or later is needed`);
  try {
    const v = execFileSync(process.env.LATTICE_CLAUDE ?? "claude", ["--version"], { encoding: "utf8" }).trim();
    versionOk(v) ? ok(`Claude Code ${v}`) : fail(`Claude Code ${v}: ${MIN_CLAUDE.join(".")} or later is needed`);
  } catch {
    fail("Claude Code was not found (set LATTICE_CLAUDE if it is not on your PATH)");
  }
  let found: ReturnType<typeof policyOrFail>;
  try {
    found = policyOrFail();
  } catch (e) {
    fail((e as Error).message);
    return 1;
  }
  const { policy } = found;
  ok(`Policy ${policy.policyPath}`);
  for (const [name, l] of Object.entries(policy.launches)) {
    for (const v of Object.values(l.env)) if (v.startsWith("$") && !process.env[v.slice(1)]) fail(`${name}: environment variable ${v.slice(1)} is not set`);
  }
  say("\nNot protected:");
  if (policy.file.shell === "allow-unsafe") warn("Shell commands are on. They can bypass every limit, including this policy file.");
  if (policy.file.web === "allow") warn("Web access is on. An agent could send out anything it can read.");
  if (existsSync("/etc/claude-code/managed-settings.json"))
    warn("Managed Claude Code settings exist. If they disable hooks, lattice run will stop Claude Code.");
  warn('Starting "claude" directly instead of "lattice run" skips lattice completely.');
  warn("Other programs running as your user can read lattice's keys and change its files.");
  for (const d of policy.labels.keys()) {
    if (d === policy.projectRoot) warn("The whole project is an allowed folder, so agents can read files such as .env in it.");
    if (/^\/mnt\/[a-z]\//.test(d)) warn(`${d} is on a Windows disk. It is slower, and Windows programs can change it at any time.`);
  }
  return bad ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const opts = (options: NonNullable<Parameters<typeof parseArgs>[0]>["options"]) =>
    parseArgs({ args: rest, options, strict: true }).values as Record<string, string | string[] | boolean | undefined>;
  switch (command) {
    case "init": {
      const path = join(process.cwd(), POLICY_FILE);
      if (existsSync(path)) throw new UserError(`${POLICY_FILE} already exists. It was not changed.`);
      writeFileSync(path, STARTER, { flag: "wx" });
      say(`Created ${POLICY_FILE}. It gives read-only access to this folder.\nEdit it, then run: lattice run`);
      return 0;
    }
    case "run":
      return run(rest);
    case "serve": {
      const b = await startBroker();
      say(`Broker running at ${b.running.url}. Press Ctrl+C to stop.`);
      await new Promise<void>((done) => {
        process.once("SIGINT", () => done());
        process.once("SIGTERM", () => done());
      });
      await b.stop();
      return 0;
    }
    case "stdio": {
      const { agent } = opts({ agent: { type: "string" } });
      if (!agent) throw new UserError("Add --agent <name>, matching an entry under agents in the policy.");
      await stdio(agent as string);
      return -1;
    }
    case "hook":
      return hook();
    case "doctor":
      return doctor();
    case "status": {
      const s = (await admin(oneBroker(policyOrFail().stateDir), "status")) as unknown as {
        shell: string;
        problems: string[];
        agents: { agent: string; type: string | null; parents: string[]; tools: string[]; resources: string[]; temporaryUntil: number | null }[];
      };
      say(`Shell: ${s.shell}`);
      for (const p of s.problems) say(`Problem: ${p}`);
      for (const a of s.agents)
        say(
          `\n${a.agent}${a.type ? ` (${a.type})` : ""}${a.parents.length ? `, started by ${a.parents.join(" or ")}` : ""}${a.temporaryUntil ? `, temporary grant until ${new Date(a.temporaryUntil).toLocaleTimeString()}` : ""}\n  can use: ${a.resources.join(", ") || "nothing"}\n  tools:   ${a.tools.join(", ") || "none"}`,
        );
      if (!s.agents.length) say("No active agents.");
      return 0;
    }
    case "grant": {
      const v = opts({
        root: { type: "string", multiple: true },
        table: { type: "string", multiple: true },
        repo: { type: "string", multiple: true },
        minutes: { type: "string" },
      });
      const r = await admin(oneBroker(policyOrFail().stateDir), "grant", {
        roots: v.root,
        tables: v.table,
        repos: v.repo,
        minutes: v.minutes ? Number(v.minutes) : 30,
      });
      say(`Granted until ${new Date(r.until as unknown as number).toLocaleTimeString()}, or until the conversation is compacted.`);
      return 0;
    }
    case "approve-tools": {
      const { yes } = opts({ yes: { type: "boolean" } });
      const info = oneBroker(policyOrFail().stateDir);
      const { tools } = (await admin(info, "changed-tools")) as unknown as {
        tools: { server: string; print: string; tool: { name: string; description?: string; inputSchema: object } }[];
      };
      if (!tools.length) {
        say("No tools have changed.");
        return 0;
      }
      // Descriptions come from the server, so control characters are removed before printing.
      for (const t of tools)
        say(
          `\n${t.server}_${t.tool.name}\n${JSON.stringify({ description: t.tool.description, input: t.tool.inputSchema }, null, 2).replace(/[^\x20-\x7e\n]/g, "?")}`,
        );
      if (!yes) {
        say(`\n${tools.length} new or changed tool(s) are blocked. If you trust these definitions, run: lattice approve-tools --yes`);
        return 1;
      }
      const { approved } = (await admin(info, "approve-tools", { prints: tools.map((t) => t.print) })) as unknown as { approved: string[] };
      say(`\nApproved: ${approved.join(", ")}`);
      return 0;
    }
    case "verify": {
      const { checkpoint } = opts({ checkpoint: { type: "string" } });
      const { stateDir } = policyOrFail();
      const keys = openKeys(stateDir);
      const cp = checkpoint ? JSON.parse(readFileSync(checkpoint as string, "utf8")) : undefined;
      if (cp && !checkpointValid(cp, keys.publicPem)) throw new UserError("The checkpoint's own signature is not valid.");
      const { logs, problems } = verifyFolder(join(stateDir, "receipts"), keys.publicPem, cp);
      for (const r of logs)
        say(
          `${r.ok ? "ok  " : "FAIL"}  ${r.log}: ${r.ok ? `${r.records} records${r.closed ? "" : ", not closed (still running, crashed, or cut short)"}` : r.error}`,
        );
      for (const p of problems) say(`FAIL  ${p}`);
      if (!logs.length) say("No logs yet.");
      return problems.length || logs.some((r) => !r.ok) ? 1 : 0;
    }
    case "checkpoint": {
      const { stateDir } = policyOrFail();
      const file = listLogs(join(stateDir, "receipts")).at(-1);
      if (!file) throw new UserError("No logs yet.");
      say(JSON.stringify(makeCheckpoint(file, openKeys(stateDir))));
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      say(HELP);
      return 0;
    default:
      throw new UserError(`Unknown command "${command}". Run: lattice help`);
  }
}

if (realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const emit = process.emitWarning.bind(process);
  process.emitWarning = ((w: string | Error, ...a: unknown[]) => {
    if (!String(a[0] && typeof a[0] === "object" ? (a[0] as { type?: string }).type : a[0]).includes("Experimental"))
      (emit as (...x: unknown[]) => void)(w, ...a);
  }) as typeof process.emitWarning;
  main(process.argv.slice(2)).then(
    (code) => {
      if (code >= 0) process.exitCode = code;
    },
    (e) => {
      const known = e instanceof UserError || e instanceof PolicyError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
      process.stderr.write(`lattice: ${known ? (e as Error).message : `unexpected error: ${(e as Error).message}`}\n`);
      process.exitCode = 1;
    },
  );
}
