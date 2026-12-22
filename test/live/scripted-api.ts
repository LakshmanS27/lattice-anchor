import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One tool call. `tokens` in the input makes that turn look long, so the host compacts next.
 * After a compaction, script NAME continues as NAME_after.  *
 * Text may contain {{src}} (latest handle for "src" in this conversation), {{old:src}} (first one ever
 * shown to anyone) or {{kid:src}} (last one shown while playing script "kid").
 */
export interface Step {
  name: string;
  input: Record<string, unknown>;
}
export type Script = Record<string, Step[][]>;

interface Block {
  type: string;
  text?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | Block[];
}
interface Message {
  role: string;
  content: string | Block[];
}
const textOf = (c: string | Block[] | undefined): string => (typeof c === "string" ? c : (c ?? []).map((b) => b.text ?? textOf(b.content)).join("\n"));

/**
 * Stands in for the model so the real Claude Code host can be tested without
 * cost or randomness. A prompt containing RUN:name plays that script.
 */
export async function scriptedApi(script: Script) {
  const results = new Map<string, { label: string; text: string; error: boolean }>();
  const labels = new Map<string, string>();
  const first = new Map<string, string>();
  const byScript = new Map<string, string>();
  const toolLists: string[][] = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    try {
      for await (const c of req) body += c;
    } catch {
      return; // the host was killed mid-request
    }
    const url = (req.url ?? "").split("?")[0] ?? "";
    res.setHeader("content-type", "application/json");
    if (url.endsWith("/count_tokens")) return res.end('{"input_tokens":10}');
    if (!url.endsWith("/v1/messages")) {
      res.statusCode = 404;
      return res.end("{}");
    }
    const r = JSON.parse(body) as { model: string; stream?: boolean; messages: Message[]; system?: string | Block[]; tools?: { name: string }[] };
    toolLists.push((r.tools ?? []).map((t) => t.name));
    let start = -1;
    let steps: Step[][] | undefined;
    let playing = "";
    r.messages.forEach((m, i) => {
      if (m.role !== "user") return;
      if (Array.isArray(m.content))
        for (const b of m.content)
          if (b.type === "tool_result" && b.tool_use_id && labels.has(b.tool_use_id))
            results.set(b.tool_use_id, { label: labels.get(b.tool_use_id) as string, text: textOf(b.content), error: !!b.is_error });
      const name = [...textOf(m.content).matchAll(/RUN:(\w+)/g)].pop()?.[1];
      if (name && script[name]) {
        steps = script[name];
        playing = name;
        start = i;
      }
    });
    const context = `${textOf(r.system)}\n${r.messages.map((m) => textOf(m.content)).join("\n")}`;
    const latest = new Map<string, string>();
    for (const m of context.matchAll(/(h_[\w-]{22}): (?:folder "([\w-]+)"|(?:table|repository) (\S+?)\.)/g)) {
      const key = (m[2] ?? m[3]) as string;
      latest.set(key, m[1] as string);
      byScript.set(`${playing}:${key}`, m[1] as string);
      if (!first.has(key)) first.set(key, m[1] as string);
    }
    const fill = (v: unknown): unknown =>
      typeof v === "string"
        ? v.replace(/\{\{(old:)?([\w.:-]+)\}\}/g, (_, old, k) => (old ? first : latest).get(k) ?? byScript.get(k) ?? "missing")
        : Array.isArray(v)
          ? v.map(fill)
          : v && typeof v === "object"
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
            : v;
    const turn = r.messages.slice(start + 1).filter((m) => m.role === "assistant").length;
    const since = r.messages
      .slice(r.messages.findLastIndex((m) => m.role === "assistant") + 1)
      .map((m) => textOf(m.content))
      .join("\n");
    const compacting = /summary/i.test(since) && /conversation so far|detailed summary/i.test(since);
    const step = compacting ? undefined : steps?.[turn];
    const content = step
      ? step.map((s) => {
          const id = `toolu_${String(++n).padStart(10, "0")}`;
          const { label, tokens: _t, ...input } = s.input;
          labels.set(id, String(label ?? s.name));
          return { type: "tool_use", id, name: s.name, input: fill(input) as object };
        })
      : [{ type: "text", text: `<summary>finished ${compacting && script[`${playing}_after`] ? `RUN:${playing}_after` : ""}</summary>` }];
    const msg = {
      id: `msg_${++n}`,
      type: "message",
      role: "assistant",
      model: r.model,
      content,
      stop_reason: step ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: step?.some((s) => s.input.tokens) ? 990_000 : 10, output_tokens: 5 },
    };
    if (!r.stream) return res.end(JSON.stringify(msg));
    res.setHeader("content-type", "text/event-stream");
    const ev = (type: string, d: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    ev("message_start", { message: { ...msg, content: [], stop_reason: null } });
    content.forEach((c, index) => {
      if ("text" in c) {
        ev("content_block_start", { index, content_block: { type: "text", text: "" } });
        ev("content_block_delta", { index, delta: { type: "text_delta", text: c.text } });
      } else {
        ev("content_block_start", { index, content_block: { ...c, input: {} } });
        ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.input) } });
      }
      ev("content_block_stop", { index });
    });
    ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
    ev("message_stop", {});
    res.end();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    toolLists,
    result: (label: string) => [...results.values()].find((r) => r.label === label),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
