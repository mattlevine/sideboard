import { describe, expect, it } from 'vitest';
import { createEmptyThread } from '../store/thread-store.js';
import { previewOf } from './phone-preview.js';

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
