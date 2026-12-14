import type { AgentEvent, AgentKind, AgentStatus, Thread } from '../types/thread.js';
import type { AgentTurnInput } from './turn-input.js';

export type { AgentTurnInput } from './turn-input.js';

export interface TurnCommand {
  file: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** When set, written to the child process stdin (e.g. Claude stream-json). */
  stdin?: string;
  /** Temp directories removed when the child exits (MCP configs that hold tokens). */
  cleanupDirs?: string[];
  /** Run when the child exits (ends the launch's registered-MCP proxy bearer). */
  onExit?: () => void;
}

export interface AttachCommand {
  file: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
}

export interface AgentAdapter {
  kind: AgentKind;
  detect(): Promise<AgentStatus>;
  buildTurn(thread: Thread, input: string | AgentTurnInput): Promise<TurnCommand>;
  parseEvent(line: string): AgentEvent | AgentEvent[] | null;
  resolveSessionId(worktreePath: string, cached: string | null): Promise<string | null>;
  buildAttach(thread: Thread): Promise<AttachCommand>;
  /** Optional: list Linear issues via this agent's MCP connector */
  listLinearIssues?(repoPath: string): Promise<
    Array<{ id: string; identifier: string; title: string; url: string; labels: string[] }>
  >;
}

export const PLAN_MODE_INSTRUCTION =
  'Plan mode is active and must remain active until the user turns Plan mode off in the UI (or Approves / Hands off the plan). Analyze the codebase, search and read files as needed, and produce or refine a clear implementation plan. Do not modify, create, or delete any project files except via Sideboard MCP present_plan (writes .context/attachments/plan.md). When you need a clarifying decision (approach forks, auth choice, scope) — not greetings, check-ins, or an invented task menu: (1) first write a short chat message that explains the decision and what each option means (tradeoffs, when to pick it) — do not leave the user staring at bare labels; (2) then call Sideboard MCP ask_user with the same options, including a description on every option. If one option is the obvious default, proceed without asking. Sideboard shows questions in the composer and mirrors them in chat. After ask_user, wait for the user\'s next message with their answers before finalizing the plan. When the plan is ready for approval: (1) call present_plan with the full markdown plan (title + content) so Sideboard saves .context/attachments/plan.md and shows it in chat for Approve / Hand off / Copy; (2) Claude should also call ExitPlanMode after present_plan. Do not skip present_plan — the plan must be a markdown file, not only chat prose.';

/** Per-turn when Plan mode is off — agents otherwise treat present_plan as always available. */
export const PLAN_MODE_OFF_INSTRUCTION =
  'Plan mode is off. Do not call present_plan or ExitPlanMode — those only work when the user turns Plan on in the composer. If you need to propose an approach, write it in chat.';

/** Prompt prefix for this turn: plan-mode playbook, or an explicit off signal. */
export function planModeTurnInstruction(planMode: boolean): string {
  return planMode ? PLAN_MODE_INSTRUCTION : PLAN_MODE_OFF_INSTRUCTION;
}

export function permissionMode(
  thread: Pick<Thread, 'autonomy' | 'planMode' | 'sourceType'>,
): {
  claude: string;
  opencodePermission: string;
  codexSandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
} {
  // Plan mode wins over orchestration. A coordinator in Plan mode must not
  // get danger-full-access / acceptEdits just because it creates worktrees.
  if (thread.planMode) {
    return {
      claude: 'plan',
      opencodePermission: JSON.stringify({
        edit: 'deny',
        write: 'deny',
        bash: { '*': 'deny' },
      }),
      codexSandbox: 'read-only',
    };
  }
  // Orchestrators spawn Sideboard MCP which creates worktrees + thread files
  // outside `--cd`. Codex workspace-write can seatbelt those MCP children and
  // hang create_workspace; Claude does not — so Claude orch works and Codex does not.
  if (thread.sourceType === 'orchestration') {
    return {
      // acceptEdits still asks before Bash. Full autonomy means no prompts.
      claude: thread.autonomy === 'full' ? 'bypassPermissions' : 'acceptEdits',
      // Unattended coordinators cannot answer permission prompts. Explicit
      // allows override the user's OpenCode denies for this process only.
      opencodePermission: JSON.stringify({
        edit: 'allow',
        bash: { '*': 'allow' },
      }),
      codexSandbox: 'danger-full-access',
    };
  }
  if (thread.autonomy === 'full') {
    return {
      claude: 'bypassPermissions',
      opencodePermission: JSON.stringify({ '*': 'allow' }),
      codexSandbox: 'workspace-write',
    };
  }
  // Default: do not send allow rules. OpenCode's own config and defaults
  // stand, including user denies. An allow here would override them.
  return {
    claude: 'acceptEdits',
    opencodePermission: JSON.stringify({}),
    codexSandbox: 'workspace-write',
  };
}
