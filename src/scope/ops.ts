import { createHash } from "node:crypto";
import { type Constraint, type Decision, deny, type Params, type Scalar, type Scope, type ToolCall } from "./types.js";

export function isWithin(path: string, dir: string): boolean {
  if (path === dir) return true;
  return path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

export function satisfies(value: unknown, c: Constraint): boolean {
  switch (c.kind) {
    case "hidden":
      return value === undefined;
    case "within":
      return typeof value === "string" && c.dirs.some((d) => isWithin(value, d));
    case "oneOf":
      return c.values.some((v) => v === value);
    case "range":
      return Number.isSafeInteger(value) && (value as number) >= c.min && (value as number) <= c.max;
  }
}

/** Own properties only, so a tool called "constructor" is just an unknown tool. */
export const alternativesFor = (scope: Scope, tool: string): Params[] =>
  Object.hasOwn(scope.tools, tool) ? (scope.tools[tool] ?? []) : [];

export function authorize(call: ToolCall, scope: Scope): Decision {
  const alternatives = alternativesFor(scope, call.tool);
  if (!alternatives.length) return deny("tool_not_granted");
  const ok = alternatives.some((params) =>
    Object.entries(params).every(([name, c]) => satisfies(Object.hasOwn(call.args, name) ? call.args[name] : undefined, c)),
  );
  return ok ? { allow: true } : deny("argument_out_of_scope");
}

/** Intersection of two constraints, or null when nothing satisfies both. */
export function meetConstraint(a: Constraint, b: Constraint): Constraint | null {
  if (a.kind === "hidden" || b.kind === "hidden") return a.kind === b.kind ? a : null;
  if (a.kind === "oneOf" || b.kind === "oneOf") {
    const [set, other] = a.kind === "oneOf" ? [a, b] : [b as Constraint & { kind: "oneOf" }, a];
    const values = set.values.filter((v) => satisfies(v, other));
    return values.length ? { kind: "oneOf", values } : null;
  }
  if (a.kind === "range" && b.kind === "range") {
    const min = Math.max(a.min, b.min);
    const max = Math.min(a.max, b.max);
    return min <= max ? { kind: "range", min, max } : null;
  }
  if (a.kind === "within" && b.kind === "within") {
    const dirs = new Set<string>();
    for (const x of a.dirs)
      for (const y of b.dirs) {
        if (isWithin(x, y)) dirs.add(x);
        else if (isWithin(y, x)) dirs.add(y);
      }
    return dirs.size ? { kind: "within", dirs: [...dirs] } : null;
  }
  return null;
}

function meetParams(a: Params, b: Params): Params | null {
  const out: Params = { ...a };
  for (const [name, c] of Object.entries(b)) {
    const mine = Object.hasOwn(a, name) ? a[name] : undefined;
    const met = mine ? meetConstraint(mine, c) : c;
    if (!met) return null;
    out[name] = met;
  }
  return out;
}

export function constraintSubset(a: Constraint, b: Constraint): boolean {
  if (a.kind === "oneOf") return a.values.every((v) => satisfies(v, b));
  if (a.kind === "within") return b.kind === "within" && a.dirs.every((d) => b.dirs.some((e) => isWithin(d, e)));
  if (a.kind === "range") return b.kind === "range" && a.min >= b.min && a.max <= b.max;
  return b.kind === "hidden";
}

function paramsSubset(a: Params, b: Params): boolean {
  return Object.entries(b).every(([name, c]) => {
    const mine = Object.hasOwn(a, name) ? a[name] : undefined;
    return mine !== undefined && constraintSubset(mine, c);
  });
}

/** Conservative: true guarantees every call `a` permits is permitted by `b`. */
export function isSubset(a: Scope, b: Scope): boolean {
  return Object.entries(a.tools).every(([tool, alts]) => {
    const theirs = alternativesFor(b, tool);
    return alts.every((x) => theirs.some((y) => paramsSubset(x, y)));
  });
}

/** Sorted and without redundant entries, so equal scopes hash equally. */
export function normalize(scope: Scope): Scope {
  const tools: Scope["tools"] = {};
  for (const tool of Object.keys(scope.tools).sort()) {
    const alts = (scope.tools[tool] ?? []).map((p) =>
      Object.fromEntries(
        Object.keys(p)
          .sort()
          .map((k) => [k, normalizeConstraint(p[k] as Constraint)]),
      ),
    );
    const kept: Params[] = [];
    for (const alt of alts) {
      if (kept.some((k) => paramsSubset(alt, k))) continue;
      for (let i = kept.length - 1; i >= 0; i--) if (paramsSubset(kept[i] as Params, alt)) kept.splice(i, 1);
      kept.push(alt);
    }
    if (kept.length) tools[tool] = kept.sort((x, y) => (canonicalJson(x) < canonicalJson(y) ? -1 : 1));
  }
  return { tools };
}

function normalizeConstraint(c: Constraint): Constraint {
  if (c.kind === "within") {
    const dirs = [...new Set(c.dirs)].filter((d, _, all) => !all.some((e) => e !== d && isWithin(d, e)));
    return { kind: "within", dirs: dirs.sort() };
  }
  if (c.kind === "oneOf") {
    const key = (v: Scalar) => `${typeof v}:${v}`;
    const byKey = new Map(c.values.map((v) => [key(v), v]));
    return { kind: "oneOf", values: [...byKey.keys()].sort().map((k) => byKey.get(k) as Scalar) };
  }
  return c.kind === "range" ? { kind: "range", min: c.min, max: c.max } : { kind: "hidden" };
}

/** The only way child scopes are made. The result never permits more than any input. */
export function meet(...scopes: [Scope, ...Scope[]]): Scope {
  return scopes.slice(1).reduce<Scope>((a, b) => {
    const tools: Scope["tools"] = {};
    for (const [tool, alts] of Object.entries(a.tools)) {
      const met = alts.flatMap((x) => alternativesFor(b, tool).map((y) => meetParams(x, y))).filter((p) => p !== null);
      if (met.length) tools[tool] = met;
    }
    return normalize({ tools });
  }, normalize(scopes[0]));
}

/** Widens. Only for grants made by a person through the admin interface. */
export function joinForHumanGrant(a: Scope, b: Scope): Scope {
  const tools: Scope["tools"] = { ...a.tools };
  for (const [tool, alts] of Object.entries(b.tools)) tools[tool] = [...alternativesFor(a, tool), ...alts];
  return normalize({ tools });
}

export function without(scope: Scope, patterns: string[]): Scope {
  const drop = (tool: string) =>
    patterns.some((p) => (p.endsWith("*") ? tool.startsWith(p.slice(0, -1)) : p === tool));
  return normalize({ tools: Object.fromEntries(Object.entries(scope.tools).filter(([t]) => !drop(t))) });
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const scopeHash = (scope: Scope): string => sha256(canonicalJson(normalize(scope)));
