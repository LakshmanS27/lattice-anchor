import { alternativesFor, satisfies } from "../scope/ops.js";
import type { Params, Scope } from "../scope/types.js";
import { type Adapter, badHandle, granted, handleSchema, type Lookup, type Resolved, type Resource, refuse, type UpstreamTool } from "./types.js";

/** Runs in a read-only transaction whatever the server is configured to allow. */
const QUERY_TOOL = "pg_readonly";
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
export const TABLE = /^[A-Za-z_][A-Za-z0-9_$]{0,62}\.[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const OPS: Record<string, string> = {
  "=": "=",
  "!=": "<>",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",
  like: "LIKE",
  is_null: "IS NULL",
  is_not_null: "IS NOT NULL",
};

export function postgresScope(tables: string[], maxRows: number): Scope {
  if (!tables.length) return { tools: {} };
  const table: Params = { table: { kind: "oneOf", values: tables } };
  return { tools: { "postgres.select": [{ ...table, limit: { kind: "range", min: 1, max: maxRows } }], "postgres.describe": [table] } };
}

const quoteTable = (t: string) =>
  t
    .split(".")
    .map((p) => `"${p}"`)
    .join(".");

const column = { type: "string", pattern: IDENT.source };
const TOOLS: UpstreamTool[] = [
  {
    name: "describe",
    description: "List a table's columns and types.",
    inputSchema: { type: "object", properties: { table: handleSchema("an allowed table") }, required: ["table"], additionalProperties: false },
  },
  {
    name: "select",
    description: "Read rows from one table. Filters are combined with AND.",
    inputSchema: {
      type: "object",
      properties: {
        table: handleSchema("an allowed table"),
        columns: { type: "array", items: column, description: "Columns to return. Omit for all." },
        where: {
          type: "array",
          items: {
            type: "object",
            properties: { column, op: { type: "string", enum: Object.keys(OPS) }, value: { type: ["string", "number", "boolean"] } },
            required: ["column", "op"],
            additionalProperties: false,
          },
        },
        order_by: {
          type: "object",
          properties: { column, direction: { type: "string", enum: ["asc", "desc"] } },
          required: ["column"],
          additionalProperties: false,
        },
        limit: { type: "integer", minimum: 1 },
      },
      required: ["table"],
      additionalProperties: false,
    },
  },
];

export class PostgresAdapter implements Adapter {
  readonly server = "postgres";
  project(upstream: UpstreamTool[], scope: Scope): UpstreamTool[] {
    if (!upstream.some((t) => t.name === QUERY_TOOL)) return [];
    const allowed = new Set(granted(scope, this.server));
    return TOOLS.filter((t) => allowed.has(t.name));
  }

  resources(scope: Scope): Resource[] {
    const tables = new Set<string>();
    for (const tool of granted(scope, this.server))
      for (const p of alternativesFor(scope, `postgres.${tool}`)) if (p.table?.kind === "oneOf") for (const v of p.table.values) tables.add(String(v));
    return [...tables].sort().map((value) => ({ type: "table", value }));
  }

  resolve(tool: string, args: Record<string, unknown>, lookup: Lookup, scope: Scope): Resolved {
    const table = lookup(args.table, "table");
    if (table === undefined) return badHandle("table");
    if (!TABLE.test(table)) return refuse("invalid_arguments", "That table name is not supported.");
    const handles = [args.table as string];
    const done = (call: Record<string, unknown>, sql: string, params: unknown[]): Resolved => ({
      ok: true,
      call: { tool: `postgres.${tool}`, args: call },
      upstream: { name: QUERY_TOOL, args: { sql, params } },
      handles,
    });
    if (tool === "describe") {
      return done(
        { table },
        "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
        table.split("."),
      );
    }
    if (tool !== "select") return refuse("tool_not_granted", "No such tool.");
    const limit = args.limit ?? maxRows(scope, table);
    const query = buildSelect(table, args, limit);
    return "sql" in query ? done({ table, limit }, query.sql, query.params) : query;
  }
}

function maxRows(scope: Scope, table: string): number | undefined {
  const maxima = alternativesFor(scope, "postgres.select").flatMap((p) =>
    p.table && satisfies(table, p.table) && p.limit?.kind === "range" ? [p.limit.max] : [],
  );
  return maxima.length ? Math.max(...maxima) : undefined;
}

function buildSelect(table: string, args: Record<string, unknown>, limit: unknown): { sql: string; params: unknown[] } | Resolved {
  const bad = (m: string) => refuse("invalid_arguments", m);
  const ident = (v: unknown) => (typeof v === "string" && IDENT.test(v) ? `"${v}"` : null);
  if (!Number.isSafeInteger(limit) || (limit as number) < 1) return bad('"limit" must be a whole number of at least 1.');
  let columns = "*";
  if (args.columns !== undefined) {
    if (!Array.isArray(args.columns) || !args.columns.length) return bad('"columns" must be a non-empty list.');
    const names = args.columns.map(ident);
    if (names.includes(null)) return bad("A column name is not valid.");
    columns = names.join(", ");
  }
  const where: string[] = [];
  const params: unknown[] = [];
  if (args.where !== undefined) {
    if (!Array.isArray(args.where)) return bad('"where" must be a list.');
    for (const w of args.where) {
      const c = ident(w?.column);
      const op = typeof w?.op === "string" && Object.hasOwn(OPS, w.op) ? OPS[w.op] : undefined;
      if (!c || !op) return bad("A filter has an invalid column or operator.");
      if (op.startsWith("IS ")) {
        where.push(`${c} ${op}`);
        continue;
      }
      const usable =
        typeof w.value === "boolean" || (typeof w.value === "number" && Number.isFinite(w.value)) || (typeof w.value === "string" && !w.value.includes("\0"));
      if (!usable) return bad("A filter value must be text, a number or true/false.");
      params.push(w.value);
      where.push(`${c} ${op} $${params.length}`);
    }
  }
  let order = "";
  if (args.order_by !== undefined) {
    const o = args.order_by as { column?: unknown; direction?: unknown } | null;
    const c = ident(o?.column);
    if (!c || (o?.direction !== undefined && o.direction !== "asc" && o.direction !== "desc")) return bad('"order_by" is not valid.');
    order = ` ORDER BY ${c} ${o?.direction === "desc" ? "DESC" : "ASC"}`;
  }
  const sql = `SELECT ${columns} FROM ${quoteTable(table)}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}${order} LIMIT ${limit}`;
  return { sql, params };
}
