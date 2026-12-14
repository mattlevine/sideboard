import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveTaskBrief, taskBriefToSave } from './task-brief.js';

describe('task brief', () => {
  let wt = '';
  const base = () => ({
    parentThreadId: 'orch-1',
    worktreePath: wt,
    title: 'Fix login redirect',
    sourceType: 'branch' as const,
    repoPath: '/repo',
    messages: [{ role: 'user' as const, text: 'Fix the login redirect.', ts: '1' }],
  });

  beforeEach(() => {
    wt = mkdtempSync(join(tmpdir(), 'sideboard-brief-'));
  });
  afterEach(() => rmSync(wt, { recursive: true, force: true }));

  it("saves an orchestrator's first send as .context/brief.md", () => {
    expect(saveTaskBrief(base(), 'Fix the login redirect.')).toBe(true);
    expect(readFileSync(join(wt, '.context/brief.md'), 'utf8')).toBe('Fix the login redirect.\n');
  });

  it('skips a chat the person opened, a later turn, a Review tab, and an orchestration chat', () => {
    expect(taskBriefToSave({ ...base(), parentThreadId: null }, 'x')).toBeNull();
    expect(
      taskBriefToSave(
        {
          ...base(),
          messages: [
            { role: 'user', text: 'first', ts: '1' },
            { role: 'user', text: 'second', ts: '2' },
          ],
        },
        'second',
      ),
    ).toBeNull();
    expect(taskBriefToSave({ ...base(), title: 'Review' }, 'x')).toBeNull();
    expect(taskBriefToSave({ ...base(), sourceType: 'orchestration' }, 'x')).toBeNull();
    expect(taskBriefToSave(base(), '   ')).toBeNull();
  });

  it('never writes in a shared checkout: a cowboy chat or a chat on the project folder', () => {
    expect(taskBriefToSave({ ...base(), cowboy: true }, 'x')).toBeNull();
    expect(taskBriefToSave({ ...base(), repoPath: wt }, 'x')).toBeNull();
    expect(saveTaskBrief({ ...base(), cowboy: true }, 'x')).toBe(false);
    expect(existsSync(join(wt, '.context/brief.md'))).toBe(false);
  });

  it('counts a continuation as no new turn', () => {
    const thread = {
      ...base(),
      messages: [
        { role: 'user' as const, text: 'brief', ts: '1' },
        { role: 'user' as const, text: 'The previous agent process ended…', ts: '2', origin: 'continue' as const },
      ],
    };
    expect(taskBriefToSave(thread, 'brief')).not.toBeNull();
  });

  it('never replaces a brief that is already there', () => {
    mkdirSync(join(wt, '.context'), { recursive: true });
    writeFileSync(join(wt, '.context/brief.md'), 'the first brief\n');
    expect(saveTaskBrief(base(), 'a second chat on this checkout')).toBe(false);
    expect(readFileSync(join(wt, '.context/brief.md'), 'utf8')).toBe('the first brief\n');
    expect(existsSync(join(wt, '.context/brief.md'))).toBe(true);
  });
});
