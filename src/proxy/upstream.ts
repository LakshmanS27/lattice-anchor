import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { UpstreamTool } from "../adapters/types.js";
import type { Launch } from "../policy/policy.js";
import { canonicalJson, sha256 } from "../scope/ops.js";

export interface UpstreamResult {
  content: unknown[];
  isError?: boolean;
  structuredContent?: unknown;
}
export interface Upstream {
  tools(): UpstreamTool[];
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<UpstreamResult>;
  close(): Promise<void>;
}

const CALL_TIMEOUT = 10 * 60_000;

export function expandEnv(launch: Launch, env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(launch.env).map(([k, v]) => {
      if (!v.startsWith("$")) return [k, v];
      const value = env[v.slice(1)];
      if (value === undefined) throw new Error(`Environment variable ${v.slice(1)} is not set.`);
      return [k, value];
    }),
  );
}

export async function connectUpstream(server: string, launch: Launch, env: NodeJS.ProcessEnv, onChange: () => void): Promise<Upstream> {
  const client = new Client({ name: "lattice-anchor", version: "0.1.0" });
  const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env: { PATH: env.PATH ?? "", HOME: env.HOME ?? "", ...expandEnv(launch, env) }, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-2000);
  });
  try {
    await client.connect(transport);
  } catch {
    // The message may include connection strings, so only the last line's shape is safe to skip entirely.
    throw new Error(`Could not start the ${server} server (${launch.command}).${stderr ? " It wrote an error; run its command yourself to see it." : ""}`);
  }
  let tools: UpstreamTool[] = [];
  const refresh = async () => {
    const all: UpstreamTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      all.push(...page.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as UpstreamTool["inputSchema"] })));
      cursor = page.nextCursor;
    } while (cursor && all.length < 2000);
    tools = all.sort((a, b) => (a.name < b.name ? -1 : 1));
  };
  await refresh();
  client.setNotificationHandler("notifications/tools/list_changed", async () => {
    try {
      await refresh();
    } catch {
      tools = [];
    }
    onChange();
  });
  return {
    tools: () => tools,
    call: async (name, args, signal) => {
      const r = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT, ...(signal ? { signal } : {}) });
      return { content: r.content ?? [], isError: r.isError, structuredContent: r.structuredContent };
    },
    close: () => client.close(),
  };
}

const fingerprint = (t: UpstreamTool) => sha256(canonicalJson({ d: t.description ?? "", s: t.inputSchema }));

/** Remembers each tool as first seen. A tool that later changes is blocked until a person approves it. */
export class ToolPins {
  private pins: Record<string, string>;
  constructor(private readonly file: string) {
    this.pins = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }
  /** On first contact with a server every tool is recorded. Later additions are not trusted. */
  admit(server: string, tools: UpstreamTool[]): void {
    if (this.pins[`${server}.*`]) return;
    for (const t of tools) this.pins[`${server}.${t.name}`] = fingerprint(t);
    this.pins[`${server}.*`] = "seen";
    this.save();
  }
  trusted(server: string, t: UpstreamTool): boolean {
    return this.pins[`${server}.${t.name}`] === fingerprint(t);
  }
  approve(server: string, tools: UpstreamTool[]): string[] {
    const changed = tools.filter((t) => !this.trusted(server, t)).map((t) => t.name);
    for (const t of tools) this.pins[`${server}.${t.name}`] = fingerprint(t);
    this.save();
    return changed;
  }
  private save(): void {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.pins, null, 1), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}
