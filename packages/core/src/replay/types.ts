import type { TokenUsage } from '../types/thread.js';
import type { ReplayCheckResult } from './check.js';
import type { ReplayTaskKind } from './task.js';

/** What a harness reports after one task's turn. */
export interface ReplayTurn {
  threadId: string;
  worktreePath: string;
  branchName: string;
  model: string | null;
  /** Chat status when the turn ended. */
  status: string;
  /** Billed usage across every agent reply on the chat. */
  usage: TokenUsage | null;
  turns: number;
  toolCalls: number;
  /** Workspace create → turn finished. */
  wallMs: number;
  /** Turn error, timeout, or setup failure; null when the turn finished cleanly. */
  error: string | null;
}

/** One task × one agent. */
export interface ReplayResult {
  task: string;
  kind: ReplayTaskKind;
  baseCommit: string;
  /** `claude`, `codex`, … (the ACP harness id for gemini / copilot / antigravity). */
  agent: string;
  /** The chat's model; null = that agent's default. */
  model: string | null;
  /** The check's verdict. False when there was no workspace to check. */
  pass: boolean;
  /** USD the agent reported across the chat; null when it reports no cost. */
  costUsd: number | null;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  /** Agent replies on the chat (Sideboard turns, including an automatic continue). */
  turns: number;
  /** Top-level tool calls across those replies — a proxy for model round trips. */
  toolCalls: number;
  wallMs: number;
  /** Injected prompt words for this run ({@link ReplayRunFile.promptBudget} total). */
  promptWords: number | null;
  status: string;
  error: string | null;
  check: ReplayCheckResult | null;
  threadId: string | null;
  worktreePath: string | null;
  branchName: string | null;
}

export interface PromptBudgetTotal {
  totalWords: number;
  /** Surface id → words, as `prompt-budget.ts` names them. */
  surfaces: Record<string, number>;
}

/** `.context/replay/<timestamp>.json` */
export interface ReplayRunFile {
  version: 1;
  startedAt: string;
  finishedAt: string;
  /** Project the tasks ran against. */
  repoPath: string;
  /** Sideboard build that ran them — whose injected prompts are being measured. */
  sideboard: { root: string | null; commit: string | null; dirty: boolean | null };
  /**
   * Words of injected prompt text, from `pnpm --filter @sideboard-ai/core
   * prompt-budget` in that Sideboard checkout. Null when it could not be
   * measured (an installed CLI has no budget script); see `promptBudgetError`.
   */
  promptBudget: PromptBudgetTotal | null;
  promptBudgetError?: string;
  agents: string[];
  tasks: string[];
  results: ReplayResult[];
}
