import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { alternativesFor, canonicalJson, isWithin, scopeHash } from "../scope/ops.js";
import { type Constraint, type Decision, deny, type Params, type Scope, type ToolCall } from "../scope/types.js";

import type { Biscuit, PrivateKey } from "@biscuit-auth/biscuit-wasm";

type Lib = typeof import("@biscuit-auth/biscuit-wasm");

let lib: Lib | undefined;
async function load(): Promise<Lib> {
  if (lib) return lib;
  // The package prints a banner while loading, which would corrupt stdio protocols.
  const { log } = console;
  console.log = () => {};
  try {
    lib = await import("@biscuit-auth/biscuit-wasm");
  } finally {
    console.log = log;
  }
  return lib;
}

/** Datalog string literal. Anything unusual is hex-encoded, so no input can escape the quotes. */
export function literal(value: string): string {
  const plain = /^[A-Za-z0-9_ .:/@+-]*$/.test(value) && !value.startsWith("hex:");
  return `"${plain ? value : `hex:${Buffer.from(value, "utf8").toString("hex")}`}"`;
}

const scalarKey = (v: unknown) => literal(`${typeof v}:${String(v)}`);

function conditions(name: string, c: Constraint, i: number): string {
  const n = literal(name);
  switch (c.kind) {
    case "within":
      return `within(${n}, $v${i}), {${c.dirs.map(literal).join(", ")}}.contains($v${i})`;
    case "oneOf":
      return `val(${n}, $v${i}), {${c.values.map(scalarKey).join(", ")}}.contains($v${i})`;
    case "range":
      return `int(${n}, $v${i}), $v${i} >= ${c.min}, $v${i} <= ${c.max}`;
    case "hidden":
      return `absent(${n})`;
  }
}

function blockSource(scope: Scope, expires: number): string {
  // Tools with identical limits share one alternative, which keeps evaluation fast.
  const groups = new Map<string, { params: Params; tools: string[] }>();
  for (const [tool, alts] of Object.entries(scope.tools))
    for (const params of alts) {
      const key = canonicalJson(params);
      const group = groups.get(key) ?? { params, tools: [] };
      group.tools.push(tool);
      groups.set(key, group);
    }
  const alternatives = [...groups.values()].map(({ params, tools }) =>
    [
      `tool($t), {${tools.map(literal).join(", ")}}.contains($t)`,
      ...Object.entries(params).map(([n, c], i) => conditions(n, c, i)),
    ].join(", "),
  );
  return [
    `scope_hash("${scopeHash(scope)}");`,
    `check if now($t), $t < ${Math.floor(expires / 1000)};`,
    alternatives.length ? `check if ${alternatives.join(" or ")};` : `check if nothing("granted");`,
  ].join("\n");
}

function ancestors(path: string): string[] {
  const out = ["/"];
  for (let i = path.indexOf("/", 1); i > 0; i = path.indexOf("/", i + 1)) out.push(path.slice(0, i));
  if (path !== "/") out.push(path);
  return out.filter((d) => isWithin(path, d));
}

function requestSource(call: ToolCall, scope: Scope, now: number): string {
  const facts = [`tool(${literal(call.tool)})`, `now(${Math.floor(now / 1000)})`];
  const alternatives = alternativesFor(scope, call.tool);
  for (const name of new Set(alternatives.flatMap((p) => Object.keys(p)))) {
    const value = Object.hasOwn(call.args, name) ? call.args[name] : undefined;
    const n = literal(name);
    if (value === undefined) facts.push(`absent(${n})`);
    else if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
      facts.push(`val(${n}, ${scalarKey(value)})`);
      if (Number.isSafeInteger(value)) facts.push(`int(${n}, ${value})`);
      if (typeof value === "string" && value.startsWith("/"))
        for (const d of ancestors(value)) facts.push(`within(${n}, ${literal(d)})`);
    }
  }
  return `${facts.join(";\n")};\nallow if true;`;
}

/** Issues, narrows and checks capability tokens. Appended blocks can only add restrictions. */
export class TokenAuthority {
  private readonly verified = new Map<string, Biscuit>();
  private constructor(
    private readonly b: Lib,
    private readonly key: PrivateKey,
  ) {}

  static async open(keyFile: string): Promise<TokenAuthority> {
    const b = await load();
    if (!existsSync(keyFile)) {
      writeFileSync(keyFile, new b.PrivateKey(b.SignatureAlgorithm.Ed25519).toString(), { mode: 0o600, flag: "wx" });
      chmodSync(keyFile, 0o600);
    }
    return new TokenAuthority(b, b.PrivateKey.fromString(readFileSync(keyFile, "utf8").trim()));
  }

  mint(scope: Scope, expires: number): string {
    const builder = new this.b.BiscuitBuilder();
    builder.addCode(blockSource(scope, expires));
    return builder.build(this.key).toBase64();
  }

  attenuate(token: string, scope: Scope, expires: number): string {
    const block = new this.b.BlockBuilder();
    block.addCode(blockSource(scope, expires));
    return this.parse(token).appendBlock(block).toBase64();
  }

  authorize(token: string, scope: Scope, call: ToolCall, now = Date.now()): Decision {
    try {
      const biscuit = this.parse(token);
      if (!biscuit.getBlockSource(biscuit.countBlocks() - 1).includes(`scope_hash("${scopeHash(scope)}")`))
        return deny("token_rejected", "stored scope does not match the token");
      const builder = new this.b.AuthorizerBuilder();
      builder.addCode(requestSource(call, scope, now));
      builder.buildAuthenticated(biscuit).authorizeWithLimits({ max_facts: 5000, max_iterations: 200, max_time_micro: 500_000 });
      return { allow: true };
    } catch {
      return deny("token_rejected");
    }
  }

  private parse(token: string): Biscuit {
    let found = this.verified.get(token);
    if (!found) {
      found = this.b.Biscuit.fromBase64(token, this.key.getPublicKey());
      if (this.verified.size > 500) this.verified.clear();
      this.verified.set(token, found);
    }
    return found;
  }
}
