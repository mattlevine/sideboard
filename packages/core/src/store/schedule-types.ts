/** The shapes of a prompt automation and its runs (schedules.ts keeps them). */
import type { OrchestratorAgentKind } from '../agents/orchestrator-capable.js';
import type { AgentKind, Autonomy, ThreadAttachment } from '../types/thread.js';
import type { ThinkingEffort } from '../types/thinking-effort.js';
import type { ScheduleWhen } from './schedule-when.js';

export type ScheduleCreatedBy = 'mcp' | 'cli' | 'ui';

/** One fire. `error` is set when that fire failed. A sleeping Mac does not write a row. */
export interface ScheduleRunRecord {
  at: string;
  threadId: string | null;
  error?: string;
  /** Its prompt went in and was judged by its turn: an error does not slow the timer. */
  promptSent?: boolean;
  /** The turn has not ended yet (schedule-outcome.ts). */
  running?: ScheduleRunOpen;
  /** It ran in the person's cloud, and its chat was brought home (cloud/automation/mac-run-chats.ts). */
  cloud?: true;
}

/** What is needed to tell, later or after a restart, how a run's turn ended. */
export interface ScheduleRunOpen {
  /** The process watching it. */
  pid: number;
  /** The prompt as it was sent. */
  sent: string;
  /** Carried on after a session limit: any turn of `threadId` from then on is this run's. */
  since?: string;
  /** The prompt was joined onto a message made before the run fired: that message's time. */
  from?: string;
  /** The run's chat archived itself from its own turn. */
  selfArchived?: boolean;
  /** The person rewrote the queued prompt: `sent` is now their words. */
  edited?: boolean;
}

/**
 * A fire that has claimed its occurrence and not yet recorded a result. Written
 * before the slow work starts, with `nextRunAt` already advanced, so a crash or
 * relaunch mid-start never fires the same occurrence again.
 */
export interface ScheduleRunClaim {
  at: string;
  /** Process doing the fire. A dead pid means the fire was interrupted. */
  pid: number;
  /** Fresh chat the fire opened, once it exists. Removed if the prompt never sent. */
  threadId: string | null;
}

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  when: ScheduleWhen;
  /** Existing chat. Null = a new Global chat on each fire. Removed when that chat is archived. */
  threadId: string | null;
  /**
   * A registered project's path: what the cloud checks out when it runs this
   * one. It does not change the Mac's run. Null for none, and for a chat
   * target, which uses its chat's project (schedule-project.ts).
   */
  projectPath: string | null;
  agent: OrchestratorAgentKind | null;
  model: string | null;
  /**
   * Composer choices for the run. Null means "leave the chat / account default"
   * so older jobs do not reset a target chat.
   */
  effort: ThinkingEffort | null;
  fast: boolean | null;
  planMode: boolean | null;
  autonomy: Autonomy | null;
  /** Files, issues, and workspace links staged on the prompt. */
  attachments: ThreadAttachment[];
  /**
   * When a fresh chat is opened for this job, archive it after the run.
   * False leaves the chat in the sidebar so the person can keep talking
   * (a morning start-my-day run). Omitted on older jobs means true.
   */
  archiveChat: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastThreadId: string | null;
  lastError: string | null;
  /** Newest first. {@link SCHEDULE_RUN_HISTORY_LIMIT} finished ones, plus every one still running. */
  runs: ScheduleRunRecord[];
  /** Set while a fire is starting. Absent on older files. */
  pendingRun?: ScheduleRunClaim | null;
  createdBy: ScheduleCreatedBy;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduledTaskInput {
  name?: string;
  prompt: string;
  when: ScheduleWhen;
  threadId?: string | null;
  /** A registered project, by path or name. */
  projectPath?: string | null;
  agent?: AgentKind | null;
  model?: string | null;
  effort?: ThinkingEffort | null;
  fast?: boolean | null;
  planMode?: boolean | null;
  autonomy?: Autonomy | null;
  attachments?: ThreadAttachment[];
  /** Default true. False leaves a new chat open after the run. */
  archiveChat?: boolean;
  enabled?: boolean;
  createdBy: ScheduleCreatedBy;
}

export type UpdateScheduledTaskPatch = Partial<
  Pick<
    ScheduledTask,
    | 'name'
    | 'prompt'
    | 'enabled'
    | 'when'
    | 'threadId'
    | 'projectPath'
    | 'agent'
    | 'model'
    | 'effort'
    | 'fast'
    | 'planMode'
    | 'autonomy'
    | 'attachments'
    | 'archiveChat'
  >
>;
