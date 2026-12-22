import { resolve } from "node:path";
import { filesystemScope } from "../adapters/filesystem.js";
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
  "TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TaskOutput", "TaskStop", "ToolSearch", "WaitForMcpServers",
  "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "SendMessage", "ListAgents", "StructuredOutput",
]);
const SHELL = new Set(["Bash", "PowerShell", "Monitor", "BashOutput", "KillShell", "KillBash", "REPL", "Skill"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
/** Built-in file tools and the equivalent governed tool. */
const FILES: Record<string, { tool: string; param: string; changes: boolean; optional?: boolean; patterns?: string[] }> = {
  Read: { tool: "read_text_file", param: "file_path", changes: false },
  Write: { tool: "write_file", param: "file_path", changes: true },
  Edit: { tool: "edit_file", param: "file_path", changes: true },
  MultiEdit: { tool: "edit_file", param: "file_path", changes: true },
  NotebookEdit: { tool: "edit_file", param: "notebook_path", changes: true },
  Glob: { tool: "search_files", param: "path", changes: false, optional: true, patterns: ["pattern"] },
  Grep: { tool: "search_files", param: "path", changes: false, optional: true, patterns: ["glob"] },
  LS: { tool: "list_directory", param: "path", changes: false },
};

/** Translates Claude Code's lifecycle into broker calls. Anything unrecognised is refused. */
export class ClaudeHooks {
  /** Built-in calls that were allowed, waiting for their result. */
  private readonly running = new Map<string, { seq: number; session: string; agent: string }>();
  constructor(private readonly broker: Broker) {}

  handle(h: HookInput): HookOutput {
    const { epochs, policy } = this.broker;
    const agent = h.agent_id ?? MAIN;
    const context = (event: string, text: string): HookOutput => ({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
    switch (h.hook_event_name) {
      case "SessionStart": {
        if (h.source === "compact") {
          const e = epochs.compact(h.session_id, MAIN, policy.file.on_compact.drop);
          if (policy.file.on_compact.drop.length) this.broker.onToolsChanged();
          return e ? context("SessionStart", this.broker.describe(e)) : {};
        }
        const typed = policy.explicitProfile(h.agent_type);
        const e = epochs.startSession(h.session_id, h.source ?? "startup", typed ?? policy.session, policy.ttlMs);
        this.broker.onToolsChanged();
        return context("SessionStart", this.broker.describe(e));
      }
      case "PostCompact":
        // The main agent is handled by SessionStart, which can also add context.
        if (h.agent_id) epochs.compact(h.session_id, h.agent_id, policy.file.on_compact.drop);
        return {};
      case "SubagentStart": {
        const e = epochs.startSubagent(h.session_id, agent, h.agent_type ?? "", (t) => policy.profile(t));
        return context("SubagentStart", this.broker.describe(e));
      }
      case "SubagentStop":
        if (h.agent_id) epochs.stopAgent(h.session_id, h.agent_id, "subagent stopped");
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
    if (tool.startsWith(PREFIX)) return this.broker.admit(session, agent, tool.slice(PREFIX.length), args, id);
    const epoch = this.broker.epochs.active(session, agent);
    const d = epoch ? this.builtin(tool, args, h.cwd ?? this.broker.policy.projectRoot, (c) => {
      const s = authorize(c, epoch.scope);
      return s.allow ? this.broker.epochs.authorize(epoch, c) : s;
    }) : deny("unknown_agent");
    const v = this.broker.record({ session, agent, epoch: epoch?.id }, tool, args, d);
    if (v.allow) {
      if (epoch && (tool === "Agent" || tool === "Task")) this.broker.epochs.spawnRequested(epoch, typeof args.subagent_type === "string" ? args.subagent_type : "general-purpose", id);
      if (this.running.size > 5000) this.running.clear();
      this.running.set(id, { seq: v.seq, session, agent });
    }
    return v;
  }

  private builtin(tool: string, args: Record<string, unknown>, cwd: string, check: (c: ToolCall) => Decision): Decision {
    const { shell, web } = this.broker.policy.file;
    if (HARMLESS.has(tool)) return { allow: true };
    if (SHELL.has(tool)) return shell === "allow-unsafe" ? { allow: true } : deny("shell_denied");
    if (WEB.has(tool)) return web === "allow" ? { allow: true } : deny("web_denied");
    if (tool === "Agent" || tool === "Task")
      return args.isolation ? deny("argument_out_of_scope", "Subagents in a separate worktree are not supported: their files are outside the allowed folders.") : { allow: true };
    const f = Object.hasOwn(FILES, tool) ? FILES[tool] : undefined;
    if (!f) return deny("ungoverned_tool");
    const given = args[f.param];
    if (given !== undefined && typeof given !== "string") return deny("invalid_arguments");
    if (given === undefined && !f.optional) return deny("invalid_arguments");
    const path = given ?? cwd;
    // The host may expand these in ways that differ from ours, so refuse rather than guess.
    if (path.split("/").includes("..") || path.startsWith("~") || path.includes("$")) return deny("argument_out_of_scope", 'Use a plain path without "..", "~" or "$".');
    for (const p of f.patterns ?? []) {
      const pattern = args[p];
      if (pattern === undefined) continue;
      if (typeof pattern !== "string") return deny("invalid_arguments");
      if (/(^|[/{,])\.\.([/},]|$)/.test(pattern) || /(^|[{,!])[/~]/.test(pattern)) return deny("argument_out_of_scope", "Patterns must stay below the search folder.");
    }
    const real = this.broker.fs.checkPath(resolve(cwd, path), f.changes);
    if (typeof real !== "string") return deny(real.reason, real.detail);
    const d = check({ tool: `filesystem.${f.tool}`, args: { path: real } });
    if (d.allow || !f.optional || given !== undefined) return d;
    return deny(d.reason, 'The current folder is outside your permissions. Set "path" to an allowed folder. Call lattice_scope to see them.');
  }
}

const toHook = (v: Verdict): HookOutput =>
  v.allow ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Blocked by lattice (${v.reason}): ${v.message}` } };

export { filesystemScope };
