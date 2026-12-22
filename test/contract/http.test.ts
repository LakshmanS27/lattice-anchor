import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Running, serve } from "../../src/proxy/http.js";
import { type Rig, rig } from "../helpers.js";

let r: Rig;
let s: Running;
beforeEach(async () => {
  r = await rig();
  s = await serve(r.broker);
});
afterEach(async () => {
  await s.close();
  await r.broker.close();
});
const post = (path: string, token: string, body: unknown, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; text: string }>((ok, bad) => {
    const q = request(
      `${s.url}${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...headers },
      },
      (res) => {
        let text = "";
        res
          .on("data", (d) => {
            text += d;
          })
          .on("end", () => ok({ status: res.statusCode ?? 0, text }));
      },
    );
    q.on("error", bad);
    q.end(typeof body === "string" ? body : JSON.stringify(body));
  });
const start = { hook_event_name: "SessionStart", session_id: "s1", source: "startup", cwd: "/" };

describe("local HTTP server", () => {
  it("keeps the three secrets apart", async () => {
    const { hook, mcp, admin } = s.secrets;
    const use = { "/hook": hook, "/mcp": mcp, "/admin/status": admin };
    for (const path of Object.keys(use) as (keyof typeof use)[])
      for (const token of [hook, mcp, admin, "", "x"]) {
        const { status } = await post(path, token, path === "/hook" ? start : {});
        if (token === use[path]) expect(status, path).not.toBe(401);
        else expect(status, path).toBe(401);
      }
    const { token } = JSON.parse((await post("/admin/credential", admin, { agent: "reviewer" })).text);
    expect((await post("/hook", token, start)).status).toBe(401);
    expect((await post("/admin/status", token, {})).status).toBe(401);
  });
  it("refuses other sites, other hosts and broken input", async () => {
    expect((await post("/hook", s.secrets.hook, start, { host: "evil.example" })).status).toBe(403);
    expect((await post("/hook", s.secrets.hook, start, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/hook", s.secrets.hook, "{")).status).toBe(500);
    expect((await post("/hook", s.secrets.hook, null)).text).toContain("deny");
    expect((await post("/admin/grant", s.secrets.admin, { roots: ["/nope"] })).status).toBe(400);
  });
  for (const mode of ["2026-07-28", "legacy"] as const)
    it(`works with ${mode} clients`, async () => {
      await post("/hook", s.secrets.hook, start);
      const client = new Client({ name: "t", version: "1" }, { versionNegotiation: { mode: mode === "legacy" ? "legacy" : { pin: mode } } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${s.secrets.mcp}` } } }),
      );
      expect(client.getNegotiatedProtocolVersion() === "2026-07-28").toBe(mode !== "legacy");
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("filesystem_read_text_file");
      const args = { root: r.handles().src, path: "a.ts" };
      const call = (id?: string) =>
        client.callTool({ name: "filesystem_read_text_file", arguments: args, ...(id ? { _meta: { "claudecode/toolUseId": id } } : {}) });
      expect((await call("t1")).isError).toBe(true);
      await post("/hook", s.secrets.hook, {
        hook_event_name: "PreToolUse",
        session_id: "s1",
        tool_name: "mcp__lattice__filesystem_read_text_file",
        tool_input: args,
        tool_use_id: "t2",
      });
      expect(JSON.stringify((await call("t2")).content)).toContain("alpha");
      expect((await call("t2")).isError).toBe(true);
      await client.close();
    });
});
