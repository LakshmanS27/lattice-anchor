import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import { type Access, type FsEntry, filesystemScope } from "../adapters/filesystem.js";
import { githubScope, REPO } from "../adapters/github.js";
import { postgresScope, TABLE } from "../adapters/postgres.js";
import { isWithin, meet, normalize, sha256 } from "../scope/ops.js";
import type { Params, Scope } from "../scope/types.js";

const name = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, "must be lower-case letters, digits and dashes");
const access = z.enum(["read", "read-write", "full"]);
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const limit = z.union([
  z.strictObject({ one_of: z.array(scalar).min(1) }),
  z.strictObject({ min: z.int(), max: z.int() }).refine((r) => r.min <= r.max, "min is greater than max"),
  z.strictObject({ fixed: scalar }),
  z.literal("hidden"),
]);
const toolLimits = z.record(z.string(), z.union([z.literal("allow"), z.record(z.string(), limit)]));
const custom = z.record(name, z.union([z.literal("none"), z.literal("inherit"), z.strictObject({ tools: toolLimits })]));
const none = z.literal("none");
const inherit = z.literal("inherit");
const table = z.string().regex(TABLE, 'must look like "schema.table"');
const repo = z.string().toLowerCase().regex(REPO, 'must look like "owner/repository"');

const session = z.strictObject({
  ttl: z
    .string()
    .regex(/^\d{1,4}[mh]$/, 'must look like "30m" or "8h"')
    .default("8h"),
  filesystem: z
    .union([
      none,
      z.strictObject({ roots: z.record(name, z.union([z.string(), z.strictObject({ path: z.string(), access })])), access: access.default("read") }),
    ])
    .default("none"),
  postgres: z
    .union([
      none,
      z.strictObject({ tables: z.array(table).min(1), access: z.literal("read").default("read"), max_rows: z.int().min(1).max(10_000).default(100) }),
    ])
    .default("none"),
  github: z.union([none, z.strictObject({ repos: z.array(repo).min(1), access: z.enum(["read", "read-write"]).default("read") })]).default("none"),
  custom: custom.default({}),
});
const profile = z.strictObject({
  filesystem: z.union([none, inherit, z.strictObject({ roots: z.array(name).min(1).optional(), access: access.optional() })]).default("none"),
  postgres: z
    .union([
      none,
      inherit,
      z.strictObject({ tables: z.array(table).min(1).optional(), access: z.literal("read").optional(), max_rows: z.int().min(1).optional() }),
    ])
    .default("none"),
  github: z
    .union([none, inherit, z.strictObject({ repos: z.array(repo).min(1).optional(), access: z.enum(["read", "read-write"]).optional() })])
    .default("none"),
  custom: custom.default({}),
});
const launch = z.strictObject({ command: z.string().min(1), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}) });

const policySchema = z.strictObject({
  version: z.literal(1),
  shell: z.enum(["deny", "allow-unsafe"]).default("deny"),
  web: z.enum(["deny", "allow"]).default("deny"),
  session,
  agents: z.record(z.string(), z.union([none, inherit, profile])).default({}),
  on_compact: z
    .strictObject({ drop: z.array(z.string().regex(/^[a-z][a-z0-9-]*\.[\w-]*\*?$/, 'must look like "postgres.*" or "filesystem.write_file"')).default([]) })
    .default({ drop: [] }),
  servers: z.record(name, launch).default({}),
});
export type PolicyFile = z.infer<typeof policySchema>;
export type Profile = z.infer<typeof profile>;
export const profileSchema = profile;
export type Launch = z.infer<typeof launch>;

export class PolicyError extends Error {}

export function parsePolicy(text: string, file = "lattice.yaml"): PolicyFile {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, uniqueKeys: true });
  const at = (offset: number) => {
    const { line, col } = lines.linePos(offset);
    return `${file}:${line}:${col}`;
  };
  const broken = doc.errors[0];
  if (broken) throw new PolicyError(`${at(broken.pos[0])}: ${broken.message.split("\n")[0]}`);
  const parsed = policySchema.safeParse(doc.toJS({ maxAliasCount: 20 }));
  if (parsed.success) return parsed.data;
  const messages = parsed.error.issues.map((raw) => {
    const issue = deepest(raw);
    let path = [...issue.path];
    let key: string | undefined;
    if (issue.code === "unrecognized_keys") key = issue.keys[0];
    let offset = 0;
    if (key !== undefined) {
      const parent = path.length ? doc.getIn(path, true) : doc.contents;
      if (isMap(parent)) {
        const pair = parent.items.find((i) => isScalar(i.key) && i.key.value === key);
        if (isScalar(pair?.key)) offset = pair.key.range?.[0] ?? 0;
      }
    } else
      for (; path.length; path = path.slice(0, -1)) {
        const node = doc.getIn(path, true) as { range?: [number, number, number] } | undefined;
        if (node?.range) {
          offset = node.range[0];
          break;
        }
      }
    return `${at(offset)}: ${[...issue.path, ...(key ? [key] : [])].join(".") || "policy"}: ${key ? "unknown setting" : issue.message}`;
  });
  throw new PolicyError(messages.join("\n"));
}

type Issue = z.core.$ZodIssue;
/** Union errors nest. Report the branch that got furthest, with its full path. */
function deepest(issue: Issue): Issue {
  if (issue.code !== "invalid_union") return issue;
  const inner = issue.errors.flat().map((i) => deepest({ ...i, path: [...issue.path, ...i.path] } as Issue));
  return inner.sort((a, b) => b.path.length - a.path.length || Number(b.code === "unrecognized_keys") - Number(a.code === "unrecognized_keys"))[0] ?? issue;
}

export interface Policy {
  file: PolicyFile;
  hash: string;
  policyPath: string;
  projectRoot: string;
  ttlMs: number;
  session: Scope;
  /** Scope ceiling for a type of subagent. Types not listed use "*", and otherwise get nothing. */
  profile(agentType: string | undefined): Scope;
  explicitProfile(agentType: string | undefined): Scope | undefined;
  /** Turns a profile-shaped request into a scope. Throws PolicyError if it names something unknown. */
  request(p: Profile): Scope;
  labels: Map<string, string>;
  launches: Record<string, Launch>;
}

const customScope = (server: string, tools: z.infer<typeof toolLimits>): Scope => ({
  tools: Object.fromEntries(
    Object.entries(tools).map(([tool, limits]) => {
      const params: Params = {};
      if (limits !== "allow")
        for (const [p, l] of Object.entries(limits))
          params[p] =
            l === "hidden"
              ? { kind: "hidden" }
              : "one_of" in l
                ? { kind: "oneOf", values: l.one_of }
                : "fixed" in l
                  ? { kind: "oneOf", values: [l.fixed] }
                  : { kind: "range", min: l.min, max: l.max };
      return [`${server}.${tool}`, [params]];
    }),
  ),
});

const merge = (...scopes: Scope[]): Scope => normalize({ tools: Object.assign({}, ...scopes.map((s) => s.tools)) });

export function realDir(base: string, path: string): string {
  const abs = resolve(base, path.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new PolicyError(`Folder does not exist: ${path}`);
  return realpathSync.native(abs);
}

export function loadPolicy(path: string): Policy {
  const policyPath = realpathSync.native(path);
  const text = readFileSync(policyPath, "utf8");
  const file = parsePolicy(text, relative(process.cwd(), policyPath) || policyPath);
  const projectRoot = dirname(policyPath);
  const s = file.session;
  const roots: Record<string, FsEntry> = {};
  if (s.filesystem !== "none")
    for (const [n, r] of Object.entries(s.filesystem.roots))
      roots[n] =
        typeof r === "string" ? { path: realDir(projectRoot, r), access: s.filesystem.access } : { path: realDir(projectRoot, r.path), access: r.access };
  const rank = { read: 0, "read-write": 1, full: 2 };
  for (const [a, x] of Object.entries(roots))
    for (const [b, y] of Object.entries(roots))
      if (a !== b && isWithin(x.path, y.path) && rank[x.access] < rank[y.access])
        throw new PolicyError(
          `session.filesystem.roots.${a}: "${a}" is inside "${b}", which allows more, so limiting it would have no effect. List the writable folders separately.`,
        );
  const labels = new Map(Object.entries(roots).map(([n, r]) => [r.path, n]));
  for (const n of Object.keys(s.custom)) {
    if (["filesystem", "postgres", "github", "lattice"].includes(n)) throw new PolicyError(`session.custom.${n}: that name is reserved`);
    if (!file.servers[n]) throw new PolicyError(`session.custom.${n}: add how to start it under servers.${n}`);
  }

  const request = (p: Profile): Scope => {
    const parts: Scope[] = [];
    if (p.filesystem !== "none" && s.filesystem !== "none") {
      const want = p.filesystem === "inherit" ? {} : p.filesystem;
      const entries = (want.roots ?? Object.keys(roots)).map((n) => {
        const r = roots[n];
        if (!r) throw new PolicyError(`Unknown folder name "${n}".`);
        return { path: r.path, access: (want.access ?? r.access) as Access };
      });
      parts.push(filesystemScope(entries));
    }
    if (p.postgres !== "none" && s.postgres !== "none") {
      const want = p.postgres === "inherit" ? {} : p.postgres;
      parts.push(postgresScope(want.tables ?? s.postgres.tables, want.max_rows ?? s.postgres.max_rows));
    }
    if (p.github !== "none" && s.github !== "none") {
      const want = p.github === "inherit" ? {} : p.github;
      parts.push(githubScope(want.repos ?? s.github.repos, want.access ?? s.github.access));
    }
    for (const [n, c] of Object.entries(p.custom)) {
      const base = s.custom[n];
      if (!base || base === "none" || base === "inherit") continue;
      if (c === "inherit") parts.push(customScope(n, base.tools));
      else if (c !== "none") parts.push(customScope(n, c.tools));
    }
    return merge(...parts);
  };
  const everything: Profile = {
    filesystem: "inherit",
    postgres: "inherit",
    github: "inherit",
    custom: Object.fromEntries(Object.keys(s.custom).map((n) => [n, "inherit" as const])),
  };
  const ceiling = request(everything);
  // The session section is the limit for every entry, including ones used without a parent.
  const forProfile = (p: PolicyFile["agents"][string]): Scope => (p === "none" ? { tools: {} } : p === "inherit" ? ceiling : meet(ceiling, request(p)));
  const profiles = new Map(Object.entries(file.agents).map(([t, p]) => [t, forProfile(p)]));

  const n = Number.parseInt(s.ttl, 10);
  return {
    file,
    hash: sha256(text),
    policyPath,
    projectRoot,
    ttlMs: n * (s.ttl.endsWith("h") ? 3_600_000 : 60_000),
    session: ceiling,
    profile: (t) => profiles.get(t ?? "") ?? profiles.get("*") ?? { tools: {} },
    explicitProfile: (t) => (t ? profiles.get(t) : undefined),
    request,
    labels,
    launches: launches(
      file,
      Object.values(roots).map((r) => r.path),
    ),
  };
}

function launches(file: PolicyFile, dirs: string[]): Record<string, Launch> {
  const out: Record<string, Launch> = {};
  const s = file.session;
  if (s.filesystem !== "none") out.filesystem = file.servers.filesystem ?? filesystemLaunch(dirs);
  if (s.postgres !== "none")
    out.postgres = file.servers.postgres ?? { command: "npx", args: ["-y", "@yawlabs/postgres-mcp@0.17.2"], env: { DATABASE_URL: "$DATABASE_URL" } };
  if (s.github !== "none")
    out.github = file.servers.github ?? {
      command: "github-mcp-server",
      args: ["stdio"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "$GITHUB_PERSONAL_ACCESS_TOKEN" },
    };
  for (const n of Object.keys(s.custom)) out[n] = file.servers[n] as Launch;
  return out;
}

/** The server cannot ask the person itself. The policy decides: only "access: full" folders allow deleting. */
export function filesystemLaunch(dirs: string[]): Launch {
  const main = createRequire(import.meta.url).resolve("@modelcontextprotocol/server-filesystem/package.json");
  return { command: process.execPath, args: [join(dirname(main), "dist/index.js"), "--allow-unconfirmed-delete", ...dirs], env: {} };
}
