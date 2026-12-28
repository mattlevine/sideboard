import { describe, expect, it } from 'vitest';
import { CLOUD_STOP_NOTE } from '../orchestrator/stop-reason.js';
import { createEmptyThread } from '../store/thread-store.js';
import { lastErrorField, previewOf } from './phone-preview.js';

describe('previewOf', () => {
  const thread = createEmptyThread({
    title: 'Phone',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'thread/phone',
    worktreePath: '/tmp/sb-preview-wt',
    repoPath: '/tmp/sb-preview-repo',
    agent: 'claude',
  });
  const shot = (id: string, name: string) => ({
    type: 'tool' as const,
    id,
    name: 'Read',
    filePath: `/tmp/sb-preview-wt/.context/cli/${name}`,
    status: 'done' as const,
  });

  it('names the screenshot when the last reply is only an image', () => {
    const saved = {
      ...thread,
      messages: [
        { role: 'user' as const, text: 'Phone\n\nshow me', ts: thread.createdAt },
        { role: 'agent' as const, text: '', ts: thread.createdAt, parts: [shot('1', 'a.png'), shot('2', 'b.png')] },
      ],
    };
    expect(previewOf(saved)).toBe('a.png, b.png');
  });

  it('keeps the reply text when there is some', () => {
    const saved = {
      ...thread,
      messages: [{ role: 'agent' as const, text: '**Done.**', ts: thread.createdAt, parts: [shot('1', 'a.png')] }],
    };
    expect(previewOf(saved)).toBe('Done.');
  });
});

describe('lastErrorField', () => {
  const base = createEmptyThread({
    title: 'Review',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'thread/review',
    worktreePath: '/tmp/sb-preview-wt',
    repoPath: '/tmp/sb-preview-repo',
    agent: 'claude',
  });

  it('sends a stop reason, not a canned stop label', () => {
    const reason = 'The plan requires a different-harness review';
    expect(lastErrorField({ ...base, status: 'stopped', lastError: reason })).toEqual({ lastError: reason });
    expect(lastErrorField({ ...base, status: 'stopped', lastError: 'Stopped by the user' })).toEqual({});
    expect(lastErrorField({ ...base, status: 'stopped', lastError: 'Stopped (queue cleared)' })).toEqual({});
    // A chat back from the cloud stopped: an ordinary stop, not a notice.
    expect(lastErrorField({ ...base, status: 'stopped', lastError: CLOUD_STOP_NOTE })).toEqual({});
  });

  it('still sends a failure, and nothing for a healthy chat', () => {
    expect(lastErrorField({ ...base, status: 'error', lastError: 'exit 1: API Error' })).toEqual({
      lastError: 'exit 1: API Error',
    });
    expect(lastErrorField({ ...base, status: 'idle', lastError: 'old note' })).toEqual({});
  });
});
