import { describe, expect, it } from 'vitest';
import type { Thread } from '../../types/thread.js';
import { claimOf, isMacOnlyTool, readyForAsk, servedByThisMac } from './eligibility.js';

const chat = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, agent: 'claude', status: 'running', worktreePath: '/w/repo/a', repoPath: '/w/repo', ...patch }) as Thread;

const facts = { ownTurn: () => true, usedMacOnly: () => false, localModel: false };
const claim = (threads: Thread[], more: Partial<typeof facts> = {}) => claimOf({ id: 'w', path: '/w/repo/a' }, threads, { ...facts, ...more });

describe('F11: what the cloud could continue', () => {
  it('counts the chats of exactly this checkout', () => {
    const c = claim([chat('here'), chat('sibling', { worktreePath: '/w/repo/b' }), chat('main', { worktreePath: '/w/repo' }), chat('gone', { status: 'archived' })]);
    expect(c.running.map((t) => t.id)).toEqual(['here']);
    expect(c.stays).toBeNull();
  });

  it('leaves a workspace here when a running turn could not move', () => {
    expect(claim([chat('a', { agent: 'cursor' })]).stays).toContain('agent');
    expect(claim([chat('a'), chat('b', { agent: 'cursor' })]).stays).toContain('agent');
    expect(claim([chat('a')], { ownTurn: () => false }).stays).toContain('outside');
    expect(claim([chat('a')], { usedMacOnly: () => true }).stays).toContain('only this Mac');
    expect(claim([chat('a')], { localModel: true }).stays).toContain('served by this Mac');
    expect(claim([chat('a', { status: 'idle' })], { localModel: true }).stays).toBeNull();
  });

  it('knows the tools and models only this Mac has', () => {
    for (const name of ['mcp__claude-in-chrome__navigate', 'mcp__sideboard__run_dev_script', 'mcp__sideboard_rpc__computer_use', 'mcp__ios-simulator__tap']) expect(isMacOnlyTool(name)).toBe(true);
    for (const name of ['Bash', 'Edit', 'mcp__sideboard__github_comment']) expect(isMacOnlyTool(name)).toBe(false);
    expect(servedByThisMac({ ANTHROPIC_BASE_URL: 'http://localhost:11434' })).toBe(true);
    expect(servedByThisMac({ OPENAI_BASE_URL: 'https://api.example.com' })).toBe(false);
  });
});

describe('an idle workspace a message could start', () => {
  const at = (iso: string) => Date.parse(iso);
  const idle = (id: string, patch: Partial<Thread> = {}) => chat(id, { status: 'idle', ...patch });
  const quiet = [idle('one', { updatedAt: '2026-12-25T10:00:00.000Z' }), idle('two', { updatedAt: '2026-12-25T11:00:00.000Z' })];

  it('is ready once the copy is at least as new as its last change', () => {
    expect(claim(quiet).quietSince).toBe(at('2026-12-25T11:00:00.000Z'));
    expect(readyForAsk(claim(quiet), at('2026-12-25T11:00:00.000Z'))).toEqual({ ready: true });
    expect(readyForAsk(claim(quiet), at('2026-12-25T10:30:00.000Z'))).toEqual({});
    expect(readyForAsk(claim(quiet), null)).toEqual({});
  });

  it('says so when the person has not let idle workspaces be copied', () => {
    expect(readyForAsk(claim(quiet), 'off')).toEqual({ noIdle: true });
    expect(readyForAsk(claim([chat('one')]), 'off')).toEqual({});
  });

  it('is not while anything runs or waits there, or when only this Mac can run it', () => {
    for (const patch of [{ status: 'running' }, { status: 'queued' }, { queue: [{}] }] as Partial<Thread>[]) {
      expect(claim([idle('one', patch)]).quietSince).toBeNull();
    }
    expect(claim(quiet, { localModel: true }).quietSince).toBeNull();
    expect(claim([idle('one', { agent: 'cursor' })]).quietSince).toBeNull();
  });
});
