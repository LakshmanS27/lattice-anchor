import { DatabaseSync } from "node:sqlite";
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
  const transport = new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: { PATH: env.PATH ?? "", HOME: env.HOME ?? "", ...expandEnv(launch, env) },
    stderr: "pipe",
  });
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
  // Registered first, so a change during the first listing is not missed.
  client.setNotificationHandler("notifications/tools/list_changed", async () => {
    try {
      await refresh();
    } catch {
      tools = [];
    }
    onChange();
  });
  await refresh();
  return {
    tools: () => tools,
    call: async (name, args, signal) => {
      const r = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT, ...(signal ? { signal } : {}) });
      return { content: r.content ?? [], isError: r.isError, structuredContent: r.structuredContent };
    },
    close: () => client.close(),
  };
}

export const fingerprint = (t: UpstreamTool) => sha256(canonicalJson({ d: t.description ?? "", s: t.inputSchema }));

/** Remembers each tool as first seen. A tool that later changes is blocked until a person approves it. */
export class ToolPins {
  private readonly db: DatabaseSync;
  /** Kept in the shared database, so brokers running side by side cannot undo each other's changes. */
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS pins (server TEXT NOT NULL, tool TEXT NOT NULL, print TEXT NOT NULL, PRIMARY KEY (server, tool))",
    );
  }
  private put(server: string, prints: [string, string][]): void {
    const add = this.db.prepare("INSERT OR REPLACE INTO pins (server, tool, print) VALUES (?, ?, ?)");
    for (const [tool, print] of prints) add.run(server, tool, print);
  }
  private tx(fn: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  /** On first contact with a server every tool is recorded. Later additions are not trusted. */
  admit(server: string, tools: UpstreamTool[]): void {
    this.tx(() => {
      if (this.db.prepare("SELECT 1 FROM pins WHERE server = ? AND tool = ''").get(server)) return;
      this.put(server, [["", "seen"], ...tools.map((t) => [t.name, fingerprint(t)] as [string, string])]);
    });
  }
  trusted(server: string, t: UpstreamTool): boolean {
    const row = this.db.prepare("SELECT print FROM pins WHERE server = ? AND tool = ?").get(server, t.name) as { print: string } | undefined;
    return t.name !== "" && row?.print === fingerprint(t);
  }
  approve(server: string, tools: UpstreamTool[]): void {
    this.tx(() =>
      this.put(
        server,
        tools.map((t) => [t.name, fingerprint(t)]),
      ),
    );
  }
  close(): void {
    this.db.close();
  }
}
