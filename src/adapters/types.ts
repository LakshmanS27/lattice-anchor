import type { DenyReason, Scope, ToolCall } from "../scope/types.js";

export interface JsonSchema {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}
export interface UpstreamTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}
export type ResourceType = "dir" | "table" | "repo";
export interface Resource {
  type: ResourceType;
  value: string;
}
/** Looks a handle up in the caller's own epoch. */
export type Lookup = (handle: unknown, type: ResourceType) => string | undefined;

export type Resolved =
  | { ok: true; call: ToolCall; upstream: { name: string; args: Record<string, unknown> }; handles: string[] }
  | { ok: false; reason: DenyReason; detail: string };

export interface Adapter {
  readonly server: string;
  /** Visible tools for a scope. Pure: the same inputs always give the same output. */
  project(upstream: UpstreamTool[], scope: Scope): UpstreamTool[];
  /** Turns what the agent sent into canonical arguments and the real upstream call. */
  resolve(tool: string, args: Record<string, unknown>, lookup: Lookup, scope: Scope): Resolved;
  resources(scope: Scope): Resource[];
}

export const refuse = (reason: DenyReason, detail: string): Resolved => ({ ok: false, reason, detail });

export const handleSchema = (what: string) => ({
  type: "string",
  description: `Handle for ${what}. Starts with "h_". Call lattice_scope to list your current handles.`,
});

export const badHandle = (param: string): Resolved =>
  refuse(
    "unknown_handle",
    `"${param}" is not one of your current handles. Handles end when a conversation is compacted or an agent stops. Call lattice_scope to get current ones.`,
  );

/** Rejects anything the visible schema does not name. */
export function checkShape(schema: JsonSchema, args: Record<string, unknown>): Resolved | undefined {
  const known = schema.properties ?? {};
  const extra = Object.keys(args).find((k) => !Object.hasOwn(known, k));
  if (extra !== undefined) return refuse("invalid_arguments", `Unknown argument "${extra.slice(0, 40)}".`);
  const missing = (schema.required ?? []).find((k) => args[k] === undefined);
  return missing ? refuse("invalid_arguments", `Missing argument "${missing}".`) : undefined;
}

export const granted = (scope: Scope, server: string): string[] =>
  Object.keys(scope.tools)
    .filter((t) => t.startsWith(`${server}.`))
    .map((t) => t.slice(server.length + 1));
