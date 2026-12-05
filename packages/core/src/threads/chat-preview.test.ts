import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { chatPreviewFields, clipPreviewMarkdown } from './chat-preview.js';

function thread(messages: Thread['messages']): Thread {
  return { id: 't1', updatedAt: '2026-12-01T00:00:00.000Z', messages } as Thread;
}

describe('chatPreviewFields', () => {
  it('returns the latest agent reply, not a later user prompt', () => {
    const fields = chatPreviewFields(
      thread([
        { role: 'agent', text: 'old', ts: '2026-12-01T01:00:00.000Z' },
        { role: 'agent', text: 'Done — opened #12.', ts: '2026-12-01T02:00:00.000Z' },
        { role: 'user', text: 'thanks', ts: '2026-12-01T03:00:00.000Z' },
      ]),
    );
    expect(fields.reply).toBe('Done — opened #12.');
    expect(fields.replyAt).toBe('2026-12-01T02:00:00.000Z');
    expect(fields.lastActivityAt).toBe('2026-12-01T03:00:00.000Z');
    expect(fields.replyClipped).toBe(false);
  });

  it('prefers the text parts of the last turn and skips empty agent stubs', () => {
    const fields = chatPreviewFields(
      thread([
        {
          role: 'agent',
          text: '',
          ts: '2026-12-01T01:00:00.000Z',
          parts: [
            { type: 'tool', id: 'a', name: 'Bash', status: 'done' },
            { type: 'text', text: 'Tests pass.' },
          ],
        },
        { role: 'agent', text: '', ts: '2026-12-01T02:00:00.000Z' },
      ] as Thread['messages']),
    );
    expect(fields.reply).toBe('Tests pass.');
  });

  it('falls back to updatedAt when there are no messages', () => {
    const fields = chatPreviewFields(thread([]));
    expect(fields).toMatchObject({ reply: '', replyAt: null, lastActivityAt: '2026-12-01T00:00:00.000Z' });
  });
});

describe('clipPreviewMarkdown', () => {
  it('closes a code fence the clip cut open', () => {
    const text = `intro\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(50)}\`\`\`\n`;
    const out = clipPreviewMarkdown(text, 80);
    expect(out.match(/```/g)?.length).toBe(2);
    expect(out.endsWith('…')).toBe(true);
  });

  it('leaves short text alone', () => {
    expect(clipPreviewMarkdown('hi', 80)).toBe('hi');
  });
});
