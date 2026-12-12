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
 */
const BOUNDARY = {
  isolation: /work only in this cwd|never run git\b/gi,
  upstream: /never `?upstream\b/gi,
  defaultBranchPush: /push main\/master|push[^.\n]{0,20}default branch directly/gi,
  merge: /\bmerge\b[^.\n]{0,60}\bonly (?:on|when|if)\b/gi,
  failingTests: /\btest fails\b/gi,
  credentials: /tokens? in the environment/gi,
  screenshots: /screenshot[^.\n]{0,40}leaves the Mac/gi,
  reviewInChat: /review in chat/gi,
} as const;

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
    'reviewInChat',
  ] as const)('a worktree agent gets the %s boundary exactly once', (boundary) => {
    expect(count(workerFresh(), boundary)).toBe(1);
  });

  it.each(['isolation', 'upstream', 'merge', 'screenshots', 'reviewInChat'] as const)(
    'an orchestrator gets the %s boundary exactly once',
    (boundary) => {
      expect(count(coordinator(), boundary)).toBe(1);
    },
  );

  it('the worktree reminder keeps the boundaries hardest to undo for resumed turns', () => {
    const reminder = [surfaces['worktree.reminder']];
    for (const b of ['isolation', 'upstream', 'merge'] as const) expect(count(reminder, b), b).toBe(1);
  });

  it('the issue-tools reminder keeps the review rule for resumed turns', () => {
    expect(surfaces['issue-tools.reminder']).toMatch(/review stays in chat/i);
  });
});
