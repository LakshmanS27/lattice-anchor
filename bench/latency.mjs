// Added time per call, compared with calling the same server directly. Runs in a few seconds.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { filesystemLaunch, loadPolicy } from "../dist/policy/policy.js";
import { Broker } from "../dist/proxy/broker.js";
import { serve } from "../dist/proxy/http.js";

const N = Number(process.env.N ?? 1000);
const root = mkdtempSync(join(tmpdir(), "lattice-bench-"));
mkdirSync(join(root, "src"));
writeFileSync(join(root, "src/a.txt"), "hello");
writeFileSync(join(root, "lattice.yaml"), "version: 1\nsession: { filesystem: { roots: { src: { path: ./src, access: read-write } } } }\n");
const broker = await Broker.open({ policy: loadPolicy(join(root, "lattice.yaml")), stateDir: mkdtempSync(join(tmpdir(), "lattice-bench-state-")) });
const s = await serve(broker);
const hook = (body) =>
  fetch(`${s.url}/hook`, {
    method: "POST",
    headers: { authorization: `Bearer ${s.secrets.hook}` },
    body: JSON.stringify({ session_id: "b", cwd: root, ...body }),
  }).then((r) => r.json());
await hook({ hook_event_name: "SessionStart", source: "startup" });
const handle = broker.epochs.handles(broker.epochs.active("b", "main"))[0].id;

const direct = new Client({ name: "bench", version: "1" });
const l = filesystemLaunch([join(root, "src")]);
await direct.connect(new StdioClientTransport({ command: l.command, args: l.args, stderr: "ignore" }));
const governed = new Client({ name: "bench", version: "1" });
await governed.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${s.secrets.mcp}` } } }));

const times = { direct: [], hook: [], governed: [] };
const time = async (k, f) => {
  const t = performance.now();
  await f();
  times[k].push(performance.now() - t);
};
for (let i = 0; i < N + 50; i++) {
  if (i === 50) for (const k of Object.keys(times)) times[k] = []; // warm-up
  const args = { root: handle, path: "a.txt" };
  await time("direct", () => direct.callTool({ name: "read_text_file", arguments: { path: join(root, "src/a.txt") } }));
  await time("hook", () =>
    hook({ hook_event_name: "PreToolUse", tool_name: "mcp__lattice__filesystem_read_text_file", tool_input: args, tool_use_id: `t${i}` }),
  );
  await time("governed", async () => {
    const r = await governed.callTool({ name: "filesystem_read_text_file", arguments: args, _meta: { "claudecode/toolUseId": `t${i}` } });
    if (r.isError) throw new Error(JSON.stringify(r.content));
  });
}
const at = (k, q) => times[k].sort((a, b) => a - b)[Math.floor(times[k].length * q)];
for (const k of Object.keys(times)) console.log(`${k.padEnd(9)} p50 ${at(k, 0.5).toFixed(2)} ms   p95 ${at(k, 0.95).toFixed(2)} ms`);
console.log(`added p95 (governed minus direct): ${(at("governed", 0.95) - at("direct", 0.95)).toFixed(2)} ms, plus the hook`);
await direct.close();
await governed.close();
await s.close();
await broker.close();
process.exit(0);
