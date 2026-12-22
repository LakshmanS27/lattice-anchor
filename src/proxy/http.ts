import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { filesystemScope } from "../adapters/filesystem.js";
import { githubScope, REPO } from "../adapters/github.js";
import { postgresScope, TABLE } from "../adapters/postgres.js";
import { ClaudeHooks, type HookInput } from "../host-claude/hooks.js";
import { PolicyError, realDir } from "../policy/policy.js";
import { joinForHumanGrant, sha256 } from "../scope/ops.js";
import type { Broker, Principal } from "./broker.js";

export interface Secrets {
  hook: string;
  mcp: string;
  admin: string;
}
export interface Running {
  url: string;
  port: number;
  secrets: Secrets;
  close(): Promise<void>;
}

const MAX_BODY = 16 * 1024 * 1024;
const secret = () => randomBytes(32).toString("base64url");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a), "hex"), Buffer.from(sha256(b), "hex"));

export function mcpServer(principal: Principal, broker: Pick<Broker, "listTools" | "callTool">): Server {
  const server = new Server(
    { name: "lattice", version: "0.1.0" },
    {
      capabilities: { tools: { listChanged: true } },
      instructions: "Governed files, databases and repositories. Call lattice_scope first to see your permissions and handles.",
    },
  );
  server.setRequestHandler("tools/list", async () => ({ tools: broker.listTools(principal) as never[], ttlMs: 0, cacheScope: "private" as const }));
  server.setRequestHandler("tools/call", async (req, ctx) => {
    const meta = (ctx.mcpReq._meta ?? {}) as Record<string, unknown>;
    return (await broker.callTool(
      principal,
      req.params.name,
      (req.params.arguments ?? {}) as Record<string, unknown>,
      meta["claudecode/toolUseId"],
      ctx.mcpReq.signal,
    )) as never;
  });
  return server;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function serve(broker: Broker, port = 0): Promise<Running> {
  const secrets: Secrets = { hook: secret(), mcp: secret(), admin: secret() };
  const credentials = new Map<string, string>();
  const hooks = new ClaudeHooks(broker);
  const handler = createMcpHandler(
    (ctx) => {
      const session = ctx.authInfo?.extra?.session as string | undefined;
      return mcpServer(session ? { kind: "credential", session } : { kind: "session" }, broker);
    },
    { onerror: () => {}, maxRequestBodySize: MAX_BODY },
  );
  broker.onToolsChanged = () => handler.notify.toolsChanged();
  const mcp = toNodeHandler(handler);
  const hostOk = localhostHostValidation();
  const originOk = localhostOriginValidation();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    try {
      if (!hostOk(req, res) || !originOk(req, res)) return;
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const path = (req.url ?? "").split("?")[0];
      if (path === "/mcp") {
        const session = credentials.get(sha256(token));
        if (!session && !same(token, secrets.mcp)) return json(res, 401, { error: "unauthorized" });
        (req as IncomingMessage & { auth?: unknown }).auth = { token: "", clientId: "lattice", scopes: [], extra: session ? { session } : {} };
        if (!session) broker.onHostConnected();
        return void (await mcp(req as never, res as never));
      }
      if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (path === "/hook") {
        if (!same(token, secrets.hook)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, hooks.handle(JSON.parse(await readBody(req)) as HookInput));
      }
      if (path?.startsWith("/admin/")) {
        if (!same(token, secrets.admin)) return json(res, 401, { error: "unauthorized" });
        const body = JSON.parse((await readBody(req)) || "{}");
        return json(res, 200, await admin(path.slice(7), body));
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      // A failed hook request makes the host block the action.
      if (!res.headersSent) json(res, e instanceof PolicyError ? 400 : 500, { error: e instanceof PolicyError ? e.message : "internal error" });
      else res.end();
    }
  });

  async function admin(action: string, body: Record<string, unknown>): Promise<unknown> {
    switch (action) {
      case "status":
        return {
          project: broker.policy.projectRoot,
          shell: broker.policy.file.shell,
          problems: broker.problems,
          log: broker.receipts.file,
          agents: broker.epochs.listActive().map((e) => ({
            session: e.session,
            agent: e.agent,
            type: e.agentType,
            parents: e.parents,
            epoch: e.id,
            tools: Object.keys(e.scope.tools),
            resources: broker.epochs.handles(e).map((h) => h.value),
            expires: e.expires,
            temporaryUntil: e.tempExpires,
          })),
        };
      case "credential": {
        const type = String(body.agent ?? "");
        const scope = broker.policy.explicitProfile(type);
        if (!scope) throw new PolicyError(`The policy has no agents.${type} entry.`);
        const session = `credential-${randomBytes(6).toString("hex")}`;
        broker.epochs.startStandalone(session, type, scope, broker.policy.ttlMs);
        const token = secret();
        credentials.set(sha256(token), session);
        return { token, session };
      }
      case "grant": {
        const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
        const roots = list(body.roots).map((r) => {
          const m = /^(.*?)(?::(read|read-write|full))?$/.exec(r);
          return { path: realDir(broker.policy.projectRoot, m?.[1] ?? r), access: (m?.[2] ?? "read") as "read" | "read-write" | "full" };
        });
        const tables = list(body.tables);
        const repos = list(body.repos).map((r) => r.toLowerCase());
        if (tables.some((t) => !TABLE.test(t)) || repos.some((r) => !REPO.test(r))) throw new PolicyError("A table or repository name is not valid.");
        const minutes = Number(body.minutes ?? 30);
        if (!(minutes > 0 && minutes <= 1440)) throw new PolicyError("minutes must be between 1 and 1440.");
        let scope = filesystemScope(roots);
        scope = joinForHumanGrant(
          scope,
          postgresScope(tables, broker.policy.file.session.postgres === "none" ? 100 : broker.policy.file.session.postgres.max_rows),
        );
        scope = joinForHumanGrant(scope, githubScope(repos, "read"));
        if (!Object.keys(scope.tools).length) throw new PolicyError("Nothing to grant.");
        const e = await broker.grant(body.session as string | undefined, { roots }, scope, minutes * 60_000);
        if (!e) throw new PolicyError("There is no active session to grant this to.");
        return { session: e.session, until: e.tempExpires };
      }
      case "changed-tools":
        return { tools: broker.changedTools() };
      case "approve-tools":
        return { approved: broker.approveTools(Array.isArray(body.prints) ? body.prints.map(String) : []) };
      default:
        throw new PolicyError("Unknown action.");
    }
  }

  await new Promise<void>((ok, bad) => server.once("error", bad).listen(port, "127.0.0.1", ok));
  const actual = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${actual}`,
    port: actual,
    secrets,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}
