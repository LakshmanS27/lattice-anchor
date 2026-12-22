import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { MAIN } from "../epoch/manager.js";
import type { Broker, Verdict } from "../proxy/broker.js";
import { authorize } from "../scope/ops.js";
import { type Decision, deny, type ToolCall } from "../scope/types.js";

export interface HookInput {
  hook_event_name: string;
  session_id: string;
  cwd?: string;
  source?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
}
type HookOutput = Record<string, unknown>;

const PREFIX = "mcp__lattice__";
/** Built-in tools that cannot reach files, commands or the network. */
const HARMLESS = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "ToolSearch",
  "WaitForMcpServers",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "StructuredOutput",
]);
/** Tools that reach another agent, and the argument naming it. Allowed only for the caller's own subagents. */
const TO_AGENT: Record<string, string> = { SendMessage: "to", TaskOutput: "task_id", TaskStop: "task_id" };
/** Other options can start separate processes, change folders or loosen permission prompts. */
const AGENT_OPTIONS = new Set(["description", "prompt", "subagent_type", "run_in_background", "model", "effort"]);
const SHELL = new Set(["Bash", "PowerShell", "Monitor", "BashOutput", "KillShell", "KillBash", "REPL", "Skill"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
/** Built-in file tools and the equivalent governed tool. */
const FILES: Record<string, { tool: string; also?: string; param: string; changes: boolean; optional?: boolean; patterns?: string[] }> = {
  Read: { tool: "read_text_file", param: "file_path", changes: false },
  Write: { tool: "write_file", param: "file_path", changes: true },
  Edit: { tool: "edit_file", param: "file_path", changes: true },
  MultiEdit: { tool: "edit_file", param: "file_path", changes: true },
  NotebookEdit: { tool: "edit_file", param: "notebook_path", changes: true },
  Glob: { tool: "search_files", param: "path", changes: false, optional: true, patterns: ["pattern"] },
  Grep: { tool: "search_files", also: "read_text_file", param: "path", changes: false, optional: true, patterns: ["glob"] },
  LS: { tool: "list_directory", param: "path", changes: false },
};

/** Translates Claude Code's lifecycle into broker calls. Anything unrecognised is refused. */
export class ClaudeHooks {
  /** Built-in calls that were allowed, waiting for their result. */
  private readonly running = new Map<string, { seq: number; session: string; agent: string }>();
  /** Agents renewed by SessionStart whose matching PostCompact has not arrived. Renewing twice would cancel the new handles. */
  private readonly renewed = new Set<string>();
  constructor(private readonly broker: Broker) {}

  handle(h: HookInput): HookOutput {
    const text = (v: unknown) => v === undefined || typeof v === "string";
    const object = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
    if (
      !object(h) ||
      typeof h.session_id !== "string" ||
      typeof h.hook_event_name !== "string" ||
      ![h.agent_id, h.agent_type, h.tool_name, h.tool_use_id, h.cwd, h.source].every(text) ||
      !(h.tool_input === undefined || object(h.tool_input))
    )
      return toHook(this.broker.record({ session: "unknown", agent: "unknown" }, "malformed hook event", null, deny("invalid_arguments")));
    const { epochs, policy } = this.broker;
    const agent = h.agent_id ?? MAIN;
    const context = (event: string, text: string): HookOutput => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
    switch (h.hook_event_name) {
      case "SessionStart": {
        this.broker.hooksSeen = true;
        if (h.source === "compact") {
          // Also sent when a subagent is compacted, with that subagent's ID.
          const e = epochs.compact(h.session_id, agent, policy.file.on_compact.drop);
          this.renewed.add(`${h.session_id}\0${agent}`);
          if (policy.file.on_compact.drop.length) this.broker.onToolsChanged();
          return e ? context("SessionStart", this.broker.describe(e)) : {};
        }
        if (h.agent_id) return {};
        const typed = policy.explicitProfile(h.agent_type);
        const e = epochs.startSession(h.session_id, h.source ?? "startup", typed ?? policy.session, policy.ttlMs);
        this.broker.onToolsChanged();
        return context("SessionStart", this.broker.describe(e));
      }
      case "PostCompact":
        if (!this.renewed.delete(`${h.session_id}\0${agent}`)) epochs.compact(h.session_id, agent, policy.file.on_compact.drop);
        return {};
      case "SubagentStart": {
        const e = epochs.startSubagent(h.session_id, agent, h.agent_type ?? "", (t) => policy.profile(t));
        return context("SubagentStart", this.broker.describe(e));
      }
      case "SubagentStop":
        if (h.agent_id) epochs.stopAgent(h.session_id, h.agent_id, "subagent stopped");
        return {};
      case "Stop":
        // The main agent's turn is over, so its earlier requests have either started or been refused.
        if (!h.agent_id) epochs.turnEnded(h.session_id, MAIN);
        return {};
      case "SessionEnd":
        epochs.endSession(h.session_id);
        return {};
      case "PreToolUse":
        return toHook(this.preTool(h, agent));
      case "PostToolUse":
      case "PostToolUseFailure": {
        const id = h.tool_use_id ?? "";
        if (h.tool_name === "Agent" || h.tool_name === "Task") epochs.spawnFinished(h.session_id, id);
        this.broker.dropAdmission(id);
        const r = this.running.get(id);
        if (r) {
          this.running.delete(id);
          this.broker.outcome(r.seq, h.hook_event_name === "PostToolUse", { session: r.session, agent: r.agent });
        }
        return {};
      }
      default:
        return {};
    }
  }

  private preTool(h: HookInput, agent: string): Verdict {
    const tool = h.tool_name ?? "";
    const args = h.tool_input ?? {};
    const id = h.tool_use_id ?? "";
    const session = h.session_id;
    this.renewed.delete(`${session}\0${agent}`);
    if (tool.startsWith(PREFIX)) return this.broker.admit(session, agent, tool.slice(PREFIX.length), args, id);
    const epoch = this.broker.epochs.active(session, agent);
    const d = epoch
      ? this.builtin(session, agent, tool, args, h.cwd ?? this.broker.policy.projectRoot, (c) => {
          const s = authorize(c, epoch.scope);
          return s.allow ? this.broker.epochs.authorize(epoch, c) : s;
        })
      : deny("unknown_agent");
    const v = this.broker.record({ session, agent, epoch: epoch?.id }, tool, args, d);
    if (v.allow) {
      if (epoch && (tool === "Agent" || tool === "Task"))
        this.broker.epochs.spawnRequested(epoch, typeof args.subagent_type === "string" ? args.subagent_type : "general-purpose", id);
      if (this.running.size > 5000) this.running.clear();
      this.running.set(id, { seq: v.seq, session, agent });
    }
    return v;
  }

  private builtin(session: string, agent: string, tool: string, args: Record<string, unknown>, cwd: string, check: (c: ToolCall) => Decision): Decision {
    const { shell, web } = this.broker.policy.file;
    if (HARMLESS.has(tool)) return { allow: true };
    if (SHELL.has(tool)) return shell === "allow-unsafe" ? { allow: true } : deny("shell_denied");
    if (WEB.has(tool)) return web === "allow" ? { allow: true } : deny("web_denied");
    if (Object.hasOwn(TO_AGENT, tool)) {
      const target = args[TO_AGENT[tool] as string];
      return typeof target === "string" && this.broker.epochs.isChild(session, agent, target)
        ? { allow: true }
        : deny("argument_out_of_scope", "You can only do this with subagents you started.");
    }
    if (tool === "Agent" || tool === "Task") {
      if (args.isolation)
        return deny("argument_out_of_scope", "Subagents in a separate worktree are not supported: their files are outside the allowed folders.");
      const extra = Object.keys(args).find((k) => !AGENT_OPTIONS.has(k));
      return extra === undefined ? { allow: true } : deny("argument_out_of_scope", `The option "${extra.slice(0, 40)}" is not supported for subagents.`);
    }
    const f = Object.hasOwn(FILES, tool) ? FILES[tool] : undefined;
    if (!f) return deny("ungoverned_tool");
    const given = args[f.param];
    if (given !== undefined && typeof given !== "string") return deny("invalid_arguments");
    if (given === undefined && !f.optional) return deny("invalid_arguments");
    const path = given ?? cwd;
    // The host may expand these in ways that differ from ours, so refuse rather than guess.
    if (path !== path.trim() || path.split("/").includes("..") || path.startsWith("~") || /\$[A-Z_({]/.test(path))
      return deny("argument_out_of_scope", 'Use a plain path without "..", "~" or "$".');
    for (const p of f.patterns ?? []) {
      const pattern = args[p];
      if (pattern === undefined) continue;
      if (typeof pattern !== "string") return deny("invalid_arguments");
      if (unsafePattern(pattern)) return deny("argument_out_of_scope", "Patterns must stay below the search folder.");
    }
    const real = this.broker.fs.checkPath(resolve(cwd, path), f.changes);
    if (typeof real !== "string") return deny(real.reason, real.detail);
    const needs = [f.tool, ...(f.also ? [f.also] : [])];
    // Editing a file that does not exist, or replacing nothing, creates it.
    if (f.tool === "edit_file" && (!existsSync(real) || args.old_string === "")) needs.push("write_file");
    const d = needs.map((t) => check({ tool: `filesystem.${t}`, args: { path: real } })).find((x) => !x.allow) ?? { allow: true as const };
    if (d.allow || !f.optional || given !== undefined) return d;
    return deny(d.reason, 'The current folder is outside your permissions. Set "path" to an allowed folder. Call lattice_scope to see them.');
  }
}

/** True if a glob set such as [.a] or [--/] can match a dot. */
function canBeDot(set: string): boolean {
  const body = set.slice(1, -1);
  if (/^[!^]/.test(body) || body.includes(".")) return true;
  return [...body.matchAll(/(.)-(.)/gu)].some(([, from, to]) => (from as string) <= "." && "." <= (to as string));
}

/** Anything that could climb out of the search folder, however it is spelled. */
export function unsafePattern(p: string): boolean {
  if (p !== p.trimStart() || /[\\\0]/.test(p)) return true; // padding, escapes
  if (/(^|[!{,(|])[/~]/.test(p)) return true; // absolute, or from home
  if (/[{,]\.*[,}]/.test(p)) return true; // a choice that is empty or only dots
  if (/(^|[/{},(|)])\.\.?([/{},(|)]|$)/.test(p.replace(/^\.\//, ""))) return true; // a "." or ".." step
  if (/\[[^\]]*\/[^\]]*\]/.test(p)) return true; // a set containing a slash
  return p.split("/").some((step) => {
    // Without ordinary text around them, sets and groups could spell "..".
    const sets = step.match(/\[[^\]]*\]/g) ?? [];
    const plain = step.replace(/\[[^\]]*\]/g, "").replace(/[@!+*?]\([^)]*\)/g, "");
    const only = /^[.*?]*$/.test(plain);
    return only && (/[@!+*?]\(/.test(step) || (sets.some(canBeDot) && step !== sets[0]));
  });
}

const toHook = (v: Verdict): HookOutput =>
  v.allow
    ? {}
    : {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Blocked by lattice (${v.reason}): ${v.message}`,
        },
      };
