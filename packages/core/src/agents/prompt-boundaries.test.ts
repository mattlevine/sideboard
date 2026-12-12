import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  WORKTREE_ABLETIME_MCP_TOOLS,
  WORKTREE_GITHUB_MCP_TOOLS,
  WORKTREE_LINEAR_MCP_TOOLS,
  WORKTREE_MCP_TOOLS,
} from '../mcp/profile.js';
import { renderPromptSurfaces, renderToolDescriptions, type PromptSurfaceId } from './prompt-budget.js';

/**
 * Each boundary (docs/system/conventions.md: state each boundary rule once,
 * where it belongs) is present exactly once in what an agent receives on a
 * fresh turn. The patterns match the rule, not its wording, so a rewrite that
 * keeps the rule passes and a cut that drops it (or a copy that duplicates it)
 * fails.
 *
 * The per-turn reminders are the resume copy (CLI `--resume` and compaction
 * drop the fresh-session directive), so they are checked separately.
 *
 * A boundary that belongs to one kind of tool call lives on each tool that
 * makes it, once per tool, and nowhere else: the review-write rule on every
 * Account issue write tool.
 */
const BOUNDARY = {
  isolation: /work only in this cwd|never run git\b/gi,
  upstream: /never `?upstream\b/gi,
  defaultBranchPush: /push main\/master|push[^.\n]{0,20}default branch directly/gi,
  merge: /\bmerge\b[^.\n]{0,60}\bonly (?:on|when|if)\b/gi,
  failingTests: /\btest fails\b/gi,
  credentials: /tokens? in the environment/gi,
  screenshots: /screenshot[^.\n]{0,40}leaves the Mac/gi,
  reviewWrite: /after a review[^.\n]{0,40}only when the person asked to post/gi,
  steerOthers: /steer or wake another orchestrator/gi,
  askUserWakesOwner: /(?:also )?wakes the orchestrator that owns it|ask_user already notifies/gi,
} as const;

/** Account issue tools whose calls are public to the PR or ticket author. */
const REVIEW_WRITE_TOOLS = [
  'github_comment',
  'github_update_issue',
  'linear_comment',
  'linear_update_issue',
  'abletime_comment',
  'abletime_update_task',
] as const;

type Boundary = keyof typeof BOUNDARY;

function count(texts: readonly string[], boundary: Boundary): number {
  return texts.reduce((n, t) => n + (t.match(BOUNDARY[boundary])?.length ?? 0), 0);
}

describe('prompt boundaries', () => {
  let dir = '';
  let surfaces: Record<PromptSurfaceId, string>;
  let byTool: Record<string, string>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-prompt-boundaries-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
    vi.stubEnv('HOME', join(dir, 'home'));
    surfaces = renderPromptSurfaces();
    byTool = renderToolDescriptions().byTool;
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function workerFresh(): string[] {
    const tools = [
      ...WORKTREE_MCP_TOOLS,
      ...WORKTREE_GITHUB_MCP_TOOLS,
      ...WORKTREE_LINEAR_MCP_TOOLS,
      ...WORKTREE_ABLETIME_MCP_TOOLS,
    ];
    return [
      // Includes the GitHub forge block and the process guides.
      surfaces['worktree.directive'],
      surfaces['issue-tools.directive'],
      surfaces['ui.artifact-directive'],
      surfaces['long-running.directive'],
      surfaces['pr-gate.directive'],
      ...tools.map((t) => byTool[t] ?? ''),
    ];
  }

  function coordinator(): string[] {
    return [
      surfaces['coordinator.agents-md'],
      surfaces['coordinator.system-prompt'],
      surfaces['coordinator.turn-reminder'],
      surfaces['ui.reminder'],
      ...Object.values(byTool),
    ];
  }

  it.each([
    'isolation',
    'upstream',
    'defaultBranchPush',
    'merge',
    'failingTests',
    'credentials',
    'askUserWakesOwner',
  ] as const)('a worktree agent gets the %s boundary exactly once', (boundary) => {
    expect(count(workerFresh(), boundary)).toBe(1);
  });

  it.each(['isolation', 'upstream', 'merge', 'screenshots', 'steerOthers'] as const)(
    'an orchestrator gets the %s boundary exactly once',
    (boundary) => {
      expect(count(coordinator(), boundary)).toBe(1);
    },
  );

  it('the worktree reminder keeps the boundaries hardest to undo for resumed turns', () => {
    const reminder = [surfaces['worktree.reminder']];
    for (const b of ['isolation', 'upstream', 'merge'] as const) expect(count(reminder, b), b).toBe(1);
  });

  it.each(REVIEW_WRITE_TOOLS)('%s states the review-write boundary exactly once', (tool) => {
    expect(count([byTool[tool] ?? ''], 'reviewWrite')).toBe(1);
  });

  it('no prompt or other tool restates the review-write boundary', () => {
    const writers = new Set<string>(REVIEW_WRITE_TOOLS);
    const others = Object.entries(byTool)
      .filter(([name]) => !writers.has(name))
      .map(([, text]) => text);
    // `tool-descriptions` is every tool joined; the write tools are checked one by one above.
    const prompts = Object.entries(surfaces)
      .filter(([id]) => id !== 'tool-descriptions')
      .map(([, text]) => text);
    expect(count([...prompts, ...others], 'reviewWrite')).toBe(0);
  });
});
