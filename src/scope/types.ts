export type Scalar = string | number | boolean;

/**
 * A limit on one canonical argument. Every limited argument must be present,
 * except `hidden`, which requires it to be absent.
 */
export type Constraint =
  | { kind: "within"; dirs: string[] }
  | { kind: "oneOf"; values: Scalar[] }
  | { kind: "range"; min: number; max: number }
  | { kind: "hidden" };

/** Arguments not named here are unconstrained. */
export type Params = Record<string, Constraint>;

/** Each tool maps to alternatives. A call is allowed if any one alternative accepts it. */
export interface Scope {
  tools: Record<string, Params[]>;
}

/** A call after handles and relative paths have been resolved to real resources. */
export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
}

export type DenyReason =
  | "tool_not_granted"
  | "argument_out_of_scope"
  | "token_rejected"
  | "invalid_arguments"
  | "unknown_handle"
  | "protected_path"
  | "unknown_agent"
  | "no_admission"
  | "epoch_ended"
  | "tool_quarantined"
  | "shell_denied"
  | "web_denied"
  | "ungoverned_tool"
  | "delegation_too_wide"
  | "broker_halted"
  | "internal_error";

export type Decision = { allow: true } | { allow: false; reason: DenyReason; detail?: string };

export const deny = (reason: DenyReason, detail?: string): Decision & { allow: false } => ({
  allow: false,
  reason,
  ...(detail ? { detail } : {}),
});

export const EMPTY_SCOPE: Scope = { tools: {} };
