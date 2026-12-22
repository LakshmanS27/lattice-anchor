import { alternativesFor } from "../scope/ops.js";
import type { Params, Scope } from "../scope/types.js";
import {
  type Adapter,
  badHandle,
  granted,
  handleSchema,
  type JsonSchema,
  type Lookup,
  type Resolved,
  type Resource,
  refuse,
  type UpstreamTool,
} from "./types.js";

/** Only tools that name exactly one repository. Searches and forks can reach others, so they are absent. */
const READ = [
  "get_file_contents",
  "get_commit",
  "list_commits",
  "list_branches",
  "list_tags",
  "get_tag",
  "list_releases",
  "get_latest_release",
  "get_release_by_tag",
  "list_issues",
  "issue_read",
  "list_pull_requests",
  "pull_request_read",
];
const WRITE = [
  "issue_write",
  "add_issue_comment",
  "create_branch",
  "create_or_update_file",
  "push_files",
  "delete_file",
  "create_pull_request",
  "update_pull_request",
  "pull_request_review_write",
];
export const REPO = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/;

export function githubScope(repos: string[], access: "read" | "read-write"): Scope {
  if (!repos.length) return { tools: {} };
  const p: Params = { repo: { kind: "oneOf", values: repos.map((r) => r.toLowerCase()) } };
  return { tools: Object.fromEntries((access === "read" ? READ : [...READ, ...WRITE]).map((t) => [`github.${t}`, [p]])) };
}

/** Arguments such as parent_owner and parent_repo can point at a different repository. */
const otherRepo = (name: string) => /(^|_)(owner|repo|repository|organization|org)$/i.test(name);

const FREE_TEXT = new Set(["body", "title", "message", "content", "commit_title", "commit_message", "description"]);
/** Names, tags and paths may end up in a web address, where these could lead to another repository. */
function unsafeName(value: unknown, key = ""): string | undefined {
  if (FREE_TEXT.has(key)) return undefined;
  if (typeof value === "string")
    return value.split(/[\\/]/).some((s) => s === "." || s === "..") || /%2[ef]|%5c/i.test(value) || [...value].some((c) => c < " ") ? key : undefined;
  if (typeof value !== "object" || value === null) return undefined;
  for (const [k, v] of Object.entries(value)) {
    const found = unsafeName(v, Array.isArray(value) ? key : k);
    if (found !== undefined) return found;
  }
  return undefined;
}

const eligible = (t: UpstreamTool) => {
  const p = t.inputSchema.properties ?? {};
  const r = t.inputSchema.required ?? [];
  return "owner" in p && "repo" in p && r.includes("owner") && r.includes("repo");
};

export class GithubAdapter implements Adapter {
  readonly server = "github";

  project(upstream: UpstreamTool[], scope: Scope): UpstreamTool[] {
    const allowed = new Set(granted(scope, this.server));
    return upstream
      .filter((t) => allowed.has(t.name) && eligible(t))
      .map((t) => {
        const rest = Object.fromEntries(Object.entries(t.inputSchema.properties ?? {}).filter(([k]) => !otherRepo(k)));
        const inputSchema: JsonSchema = {
          type: "object",
          properties: { repo: handleSchema("an allowed repository"), ...rest },
          required: ["repo", ...(t.inputSchema.required ?? []).filter((k) => k !== "owner" && k !== "repo")],
          additionalProperties: false,
        };
        return { name: t.name, description: (t.description ?? t.name).slice(0, 1000), inputSchema };
      });
  }

  resources(scope: Scope): Resource[] {
    const repos = new Set<string>();
    for (const tool of granted(scope, this.server))
      for (const p of alternativesFor(scope, `github.${tool}`)) if (p.repo?.kind === "oneOf") for (const v of p.repo.values) repos.add(String(v));
    return [...repos].sort().map((value) => ({ type: "repo", value }));
  }

  resolve(tool: string, args: Record<string, unknown>, lookup: Lookup): Resolved {
    const full = lookup(args.repo, "repo");
    if (full === undefined) return badHandle("repo");
    if (!REPO.test(full)) return refuse("invalid_arguments", "That repository name is not supported.");
    for (const k of ["head", "base"])
      if (typeof args[k] === "string" && (args[k] as string).includes(":"))
        return refuse("argument_out_of_scope", `"${k}" must be a branch in this repository.`);
    const bad = unsafeName(args);
    if (bad !== undefined) return refuse("argument_out_of_scope", `"${bad}" cannot contain "." or ".." as a path step, or encoded characters.`);
    const [owner, repo] = full.split("/");
    return {
      ok: true,
      call: { tool: `github.${tool}`, args: { repo: full } },
      upstream: { name: tool, args: { ...args, owner, repo } },
      handles: [args.repo as string],
    };
  }
}
