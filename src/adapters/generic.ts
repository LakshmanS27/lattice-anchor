import { alternativesFor } from "../scope/ops.js";
import type { Constraint, Params, Scope } from "../scope/types.js";
import { type Adapter, granted, type JsonSchema, type Lookup, type Resolved, type Resource, type UpstreamTool } from "./types.js";

const constraintsOn = (alts: Params[], name: string): (Constraint | undefined)[] => alts.map((p) => (Object.hasOwn(p, name) ? p[name] : undefined));

/** One permitted value everywhere means the agent has no choice, so the broker fills it in. */
function forced(alts: Params[], name: string): string | number | boolean | undefined {
  const values = new Set(constraintsOn(alts, name).map((c) => (c?.kind === "oneOf" && c.values.length === 1 ? c.values[0] : undefined)));
  return values.size === 1 ? [...values][0] : undefined;
}

/** Any other MCP server: tools are allowed or hidden, with simple limits on top-level arguments. */
export class GenericAdapter implements Adapter {
  constructor(readonly server: string) {}

  project(upstream: UpstreamTool[], scope: Scope): UpstreamTool[] {
    const allowed = new Set(granted(scope, this.server));
    return upstream
      .filter((t) => allowed.has(t.name))
      .map((t) => {
        const alts = alternativesFor(scope, `${this.server}.${t.name}`);
        const properties: Record<string, unknown> = {};
        const required = new Set(t.inputSchema.required ?? []);
        for (const [name, schema] of Object.entries(t.inputSchema.properties ?? {})) {
          const cs = constraintsOn(alts, name);
          if (cs.every((c) => c?.kind === "hidden") || forced(alts, name) !== undefined) {
            required.delete(name);
            continue;
          }
          const extra: Record<string, unknown> = {};
          if (cs.every((c) => c?.kind === "oneOf")) extra.enum = [...new Set(cs.flatMap((c) => (c?.kind === "oneOf" ? c.values : [])))];
          if (cs.every((c) => c?.kind === "range")) {
            extra.minimum = Math.min(...cs.flatMap((c) => (c?.kind === "range" ? [c.min] : [])));
            extra.maximum = Math.max(...cs.flatMap((c) => (c?.kind === "range" ? [c.max] : [])));
          }
          if (cs.every((c) => c && c.kind !== "hidden")) required.add(name);
          properties[name] = { ...(schema as object), ...extra };
        }
        const inputSchema: JsonSchema = { type: "object", properties, required: [...required].sort(), additionalProperties: false };
        return { name: t.name, description: (t.description ?? t.name).slice(0, 1000), inputSchema };
      });
  }

  resources(): Resource[] {
    return [];
  }

  resolve(tool: string, args: Record<string, unknown>, _lookup: Lookup, scope: Scope): Resolved {
    const alts = alternativesFor(scope, `${this.server}.${tool}`);
    const full = { ...args };
    for (const name of new Set(alts.flatMap((p) => Object.keys(p)))) {
      const value = forced(alts, name);
      if (value !== undefined && full[name] === undefined) full[name] = value;
    }
    return { ok: true, call: { tool: `${this.server}.${tool}`, args: full }, upstream: { name: tool, args: full }, handles: [] };
  }
}
