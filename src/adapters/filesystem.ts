import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { alternativesFor, isWithin } from "../scope/ops.js";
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

export type Access = "read" | "read-write" | "full";
export interface FsEntry {
  path: string;
  access: Access;
}

const READ = ["read_text_file", "read_media_file", "list_directory", "list_directory_with_sizes", "directory_tree", "search_files", "get_file_info"];
const WRITE = ["write_file", "append_file", "edit_file", "create_directory"];
const DELETE = ["delete_file", "delete_directory"];
/** Which path arguments each tool has, and whether using it changes that path. */
const TWO_PATHS: Record<string, { source: boolean; destination: boolean }> = {
  move_file: { source: true, destination: true },
  copy_file: { source: false, destination: true },
};
const CHANGES = new Set([...WRITE, ...DELETE]);

export function filesystemScope(entries: FsEntry[]): Scope {
  const dirs = (ok: (a: Access) => boolean) => entries.filter((e) => ok(e.access)).map((e) => e.path);
  const readable = dirs(() => true);
  const writable = dirs((a) => a !== "read");
  const deletable = dirs((a) => a === "full");
  const tools: Record<string, Params[]> = {};
  const add = (names: string[], paths: string[]) => {
    if (paths.length) for (const n of names) tools[`filesystem.${n}`] = [{ path: { kind: "within", dirs: paths } }];
  };
  add(READ, readable);
  add(WRITE, writable);
  add(DELETE, deletable);
  if (writable.length) {
    tools["filesystem.move_file"] = [{ source: { kind: "within", dirs: writable }, destination: { kind: "within", dirs: writable } }];
    tools["filesystem.copy_file"] = [{ source: { kind: "within", dirs: readable }, destination: { kind: "within", dirs: writable } }];
  }
  return { tools };
}

/** Spellings that some programs treat as the same name. */
const fold = (name: string) => name.normalize("NFKC").replace(/\p{Zs}/gu, " ");

/** True if a missing name has an existing look-alike, which another program might open instead. */
function hasLookalike(dir: string, name: string): boolean {
  const wanted = fold(name);
  return readdirSync(dir).some((entry) => fold(entry) === wanted);
}

/** Windows disks also answer to short names such as LATTIC~1.YAM, which are not listed in the folder. */
function usesShortName(real: string): boolean {
  let dir = "/";
  for (const name of real.split("/").filter(Boolean)) {
    if (/~\d/.test(name) && !readdirSync(dir).includes(name)) return true;
    dir = join(dir, name);
  }
  return false;
}

/** Real location of a path that may not exist yet. Null if it cannot be decided safely. */
export function canonicalPath(abs: string): string | null {
  if (abs.includes("\0")) return null;
  const rest: string[] = [];
  let current = resolve(abs);
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return usesShortName(real) ? null : join(real, ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    try {
      lstatSync(current);
      return null; // A symlink to something missing: creating it would write outside.
    } catch {
      /* does not exist, so check its parent */
    }
    const parent = dirname(current);
    if (parent === current) return null;
    try {
      if (hasLookalike(parent, basename(current))) return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
    rest.unshift(basename(current));
    current = parent;
  }
}

/** Protected at any depth: a policy or settings file planted in a subfolder would be used if work started there. */
const PROTECTED_NAMES = [".git", ".claude", ".mcp.json", "lattice.yaml"];
const MAX_MOVE_ENTRIES = 5000;

/** Places no agent may change, whatever its scope says. */
export class ProtectedPaths {
  private readonly noWrite: string[];
  private readonly noRead: string[];
  constructor(noWrite: string[], noRead: string[]) {
    const norm = (p: string) => (canonicalPath(p) ?? p).toLowerCase();
    this.noRead = noRead.map(norm);
    this.noWrite = [...noWrite, ...noRead].map(norm);
  }
  /** Folders that contain private broker files cannot be given to agents, since searches would reach inside. */
  exposes(dir: string): boolean {
    return this.noRead.some((d) => isWithin(d, dir.toLowerCase()) || isWithin(dir.toLowerCase(), d));
  }

  /** True if moving this folder would carry a protected item with it, or it is too big to be sure. */
  carries(dir: string): boolean {
    try {
      if (!lstatSync(dir).isDirectory()) return false;
      let seen = 0;
      const queue = [dir];
      for (let d = queue.pop(); d !== undefined; d = queue.pop())
        for (const e of readdirSync(d, { withFileTypes: true })) {
          if (++seen > MAX_MOVE_ENTRIES || PROTECTED_NAMES.includes(e.name.toLowerCase())) return true;
          if (e.isDirectory()) queue.push(join(d, e.name));
        }
      return false;
    } catch {
      return true;
    }
  }

  blocks(path: string, changes: boolean): boolean {
    // Case-insensitive on purpose: some WSL and macOS disks ignore case.
    const p = path.toLowerCase();
    if (this.noRead.some((d) => isWithin(p, d))) return true;
    if (!changes) return false;
    if (p.split("/").some((s) => PROTECTED_NAMES.includes(s))) return true;
    return this.noWrite.some((d) => isWithin(p, d) || isWithin(d, p));
  }
}

const pathParam = { type: "string", description: 'Path relative to the root, such as "auth/login.ts". Use "." for the root itself.' };

export class FilesystemAdapter implements Adapter {
  readonly server = "filesystem";
  constructor(readonly protectedPaths: ProtectedPaths) {}

  project(upstream: UpstreamTool[], scope: Scope): UpstreamTool[] {
    const allowed = new Set(granted(scope, this.server));
    return upstream
      .filter((t) => allowed.has(t.name))
      .map((t) => ({ name: t.name, description: DESCRIPTIONS[t.name] ?? t.name, inputSchema: visibleSchema(t) }));
  }

  resources(scope: Scope): Resource[] {
    const dirs = new Set<string>();
    for (const tool of granted(scope, this.server))
      for (const params of alternativesFor(scope, `filesystem.${tool}`))
        for (const c of Object.values(params)) if (c.kind === "within") for (const d of c.dirs) dirs.add(d);
    return [...dirs].sort().map((value) => ({ type: "dir", value }));
  }

  resolve(tool: string, args: Record<string, unknown>, lookup: Lookup): Resolved {
    const two = Object.hasOwn(TWO_PATHS, tool) ? TWO_PATHS[tool] : undefined;
    const canonical: Record<string, unknown> = {};
    const handles: string[] = [];
    const rest = { ...args };
    const names = two ? (["source", "destination"] as const) : (["path"] as const);
    for (const name of names) {
      const rootParam = two ? `${name}_root` : "root";
      const root = lookup(args[rootParam], "dir");
      if (root === undefined) return badHandle(rootParam);
      const relative = args[name];
      if (typeof relative !== "string") return refuse("invalid_arguments", `"${name}" must be text.`);
      if (isAbsolute(relative) || relative.startsWith("~"))
        return refuse("invalid_arguments", `"${name}" must be relative to the root handle, not an absolute path.`);
      if (relative.split(/[\\/]/).includes("..")) return refuse("argument_out_of_scope", `"${name}" cannot contain "..".`);
      const changes = two ? two[name as "source" | "destination"] : CHANGES.has(tool);
      const checked = this.checkPath(join(root, relative), changes);
      if (typeof checked !== "string") return checked;
      if (tool === "move_file" && name === "source" && this.protectedPaths.carries(checked))
        return refuse("protected_path", "That folder contains protected files, or is too large to check, so it cannot be moved.");
      if (!isWithin(checked, root)) return refuse("argument_out_of_scope", `"${name}" leads outside its root.`);
      canonical[name] = checked;
      handles.push(args[rootParam] as string);
      delete rest[rootParam];
      delete rest[name];
    }
    return { ok: true, call: { tool: `filesystem.${tool}`, args: canonical }, upstream: { name: tool, args: { ...rest, ...canonical } }, handles };
  }

  /** Shared with the host's built-in file tools, which pass real paths. */
  checkPath(abs: string, changes: boolean): string | (Resolved & { ok: false }) {
    const real = canonicalPath(abs);
    if (!real) return refuse("argument_out_of_scope", "That path cannot be checked safely.") as Resolved & { ok: false };
    // Both spellings: a protected name may itself be a link to somewhere ordinary.
    if (this.protectedPaths.blocks(real, changes) || this.protectedPaths.blocks(resolve(abs), changes))
      return refuse("protected_path", "That location is protected and cannot be used by an agent.") as Resolved & { ok: false };
    return real;
  }
}

const DESCRIPTIONS: Record<string, string> = {
  read_text_file: "Read a text file.",
  read_media_file: "Read an image, audio or other binary file.",
  list_directory: "List a folder.",
  list_directory_with_sizes: "List a folder with file sizes.",
  directory_tree: "Show a folder as a tree.",
  search_files: "Find files whose path matches a glob pattern.",
  get_file_info: "Get a file's size, dates and type.",
  write_file: "Create or overwrite a file.",
  append_file: "Add text to the end of a file.",
  edit_file: "Replace exact text in a file.",
  create_directory: "Create a folder and any missing parents.",
  delete_file: "Delete a file.",
  delete_directory: "Delete an empty folder.",
  move_file: "Move or rename a file or folder.",
  copy_file: "Copy a file.",
};

function visibleSchema(tool: UpstreamTool): JsonSchema {
  const two = Object.hasOwn(TWO_PATHS, tool.name);
  const pathNames = two ? ["source", "destination"] : ["path"];
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const name of pathNames) {
    const root = two ? `${name}_root` : "root";
    properties[root] = handleSchema("an allowed folder");
    properties[name] = pathParam;
    required.push(root, name);
  }
  for (const [k, v] of Object.entries(tool.inputSchema.properties ?? {})) if (!pathNames.includes(k)) properties[k] = v;
  for (const k of tool.inputSchema.required ?? []) if (!pathNames.includes(k)) required.push(k);
  return { type: "object", properties, required, additionalProperties: false };
}
