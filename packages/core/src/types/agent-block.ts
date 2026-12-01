/**
 * Why an agent needs attention. Process liveness stays on `ThreadStatus`;
 * this is the attention flag (Herdr `blocked`).
 * Cleared when the next user message starts a turn. An ask_user highlight
 * stays until the user answers or skips. A decision highlight stays until
 * the person acknowledges the artifact or submits the schema form. A later
 * tool in the same turn does not remove an ask or a decision — the tool
 * returns immediately, and the model often keeps going before the person
 * can answer. `reported` is a notify_orchestrator wake for the parent
 * coordinator (blockedReason / roster) — not human Needs you.
 */
export type AgentBlockSource = 'ask_user' | 'plan' | 'reported' | 'permission' | 'decision';

/**
 * Sentence shared by present_artifact and present_schema so both surfaces
 * describe the Needs you mark the same way.
 */
export const NEEDS_DECISION_HINT =
  'Pass needs_decision true only when a person must decide before you continue. An artifact is acknowledged; a schema form is submitted. That joins the Needs you list. Then stop and wait. Omit it to only open the pane.';

/** One field on a schema form the phone can complete from the Needs you list. */
export interface AgentDecisionField {
  name: string;
  label: string;
  /** JSON Schema type, when the agent sent one. */
  type?: string;
  required?: boolean;
  /** Current value. Booleans are "true" or "false". */
  value?: string;
  /** Closed set of choices. The phone shows these instead of a free-text field. */
  options?: string[];
}

/**
 * Artifact or schema form an agent marked as needing a decision.
 * The phone list answers from this payload and does not open the chat first.
 */
export interface AgentDecision {
  kind: 'artifact' | 'schema';
  id: string;
  title: string;
  /** Artifact type (html, markdown, …) or schema mode (form, table). */
  mode?: string;
  /** Short excerpt. The full document stays in the transcript. */
  summary?: string;
  fields?: AgentDecisionField[];
  /** Scalar fields that did not fit on the phone row, required ones first. */
  omitted?: string[];
}

/** Composer Allow / Deny while a tool waits on the user. */
export interface AgentPermissionPrompt {
  id: string;
  title: string;
  detail: string;
  path?: string;
  /** Offer a remembered allow (a directory, or every tool on an MCP server). */
  allowSession: boolean;
  /** Button label when it is not "Allow for this session". */
  sessionLabel?: string;
  /** Claude asked that a stray keystroke must not approve this. */
  defaultToNo?: boolean;
}

export interface AgentBlock {
  /** Short reason shown on the sidebar, board, and to orchestrators. */
  reason: string;
  source: AgentBlockSource;
  at: string;
  /** ask_user question-set signature, so a skip can drop this highlight. */
  questionSignature?: string;
  /**
   * Full ask_user payload. The composer reads this when the transcript
   * tool call never stored its input, so the sidebar highlight and the
   * chat picker stay the same question.
   */
  questions?: Array<{
    question: string;
    header?: string;
    multiSelect?: boolean;
    options: Array<{ label: string; description?: string }>;
  }>;
  /**
   * True once ask_user is in the live stream or the finished turn.
   * A mid-turn stamp without this stays off the sidebar / board / phone
   * until the picker is actually on screen. A later tool does not clear it.
   */
  onScreen?: boolean;
  permission?: AgentPermissionPrompt;
  /**
   * Set when source is decision. Enough for the phone Needs you row to
   * acknowledge an artifact or complete a schema form.
   */
  decision?: AgentDecision;
}
