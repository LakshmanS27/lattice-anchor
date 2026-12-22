import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Policy } from "../policy/policy.js";
import type { Running } from "../proxy/http.js";

export const MIN_CLAUDE = [2, 1, 295] as const;
/** Options that would turn off or replace the settings lattice depends on. */
const CONFLICTS = ["--bare", "--settings", "--mcp-config", "--safe-mode", "--setting-sources"];

/** Variables with the same effect, removed before Claude Code starts. */
const HOOKS_OFF = ["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"];
/** Never removed from Claude Code's environment, even if a server also uses them. */
const NEEDED = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TMPDIR"]);

export function conflictingFlag(args: string[]): string | undefined {
  return args.find((a) => CONFLICTS.some((c) => a === c || a.startsWith(`${c}=`)));
}

export function versionOk(text: string): boolean {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number);
  if (!v) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== MIN_CLAUDE[i]) return (v[i] as number) > (MIN_CLAUDE[i] as number);
  return true;
}

export function hookSettings(url: string, cli: string): object {
  const http = {
    type: "http",
    url: `${url}/hook`,
    timeout: 20,
    onFailure: "block",
    headers: { Authorization: "Bearer $LATTICE_HOOK_TOKEN" },
    allowedEnvVars: ["LATTICE_HOOK_TOKEN"],
  };
  // SessionStart only supports command hooks.
  const command = { type: "command", command: process.execPath, args: [cli, "hook"], timeout: 20 };
  const all = [{ matcher: "*", hooks: [http] }];
  const any = [{ hooks: [http] }];
  return {
    disableAllHooks: false,
    hooks: {
      SessionStart: [{ hooks: [command] }],
      PreToolUse: all,
      PostToolUse: all,
      PostToolUseFailure: all,
      SubagentStart: any,
      SubagentStop: any,
      PostCompact: any,
      Stop: [{ hooks: [{ ...http, onFailure: undefined }] }],
      SessionEnd: [{ hooks: [command] }],
    },
  };
}

/** Claude Code expands this itself, so the token is never written to disk. */
const MCP_TOKEN_REF = ["$", "{LATTICE_MCP_TOKEN}"].join("");

/** Everything is passed on the command line, so no Claude settings file is ever edited. */
export function launchClaude(o: {
  claude: string;
  args: string[];
  running: Running;
  policy: Policy;
  stateDir: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  stdio?: "inherit" | "pipe";
}): ChildProcess {
  const settings = join(o.stateDir, `claude-${o.running.port}.settings.json`);
  const mcp = join(o.stateDir, `claude-${o.running.port}.mcp.json`);
  writeFileSync(settings, JSON.stringify(hookSettings(o.running.url, o.cli), null, 2), { mode: 0o600 });
  writeFileSync(
    mcp,
    JSON.stringify(
      { mcpServers: { lattice: { type: "http", url: `${o.running.url}/mcp`, headers: { Authorization: `Bearer ${MCP_TOKEN_REF}` }, alwaysLoad: true } } },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const env: NodeJS.ProcessEnv = { ...o.env, LATTICE_URL: o.running.url, LATTICE_HOOK_TOKEN: o.running.secrets.hook, LATTICE_MCP_TOKEN: o.running.secrets.mcp };
  // Server credentials stay with the broker.
  for (const l of [...Object.values(o.policy.launches), ...Object.values(o.policy.file.servers)])
    for (const v of Object.values(l.env)) if (v.startsWith("$") && !NEEDED.has(v.slice(1))) delete env[v.slice(1)];
  for (const v of HOOKS_OFF) delete env[v];
  return spawn(o.claude, ["--settings", settings, "--mcp-config", mcp, "--strict-mcp-config", ...o.args], {
    cwd: process.cwd(),
    env,
    stdio: o.stdio ?? "inherit",
  });
}
