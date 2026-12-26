import { describe, expect, it } from 'vitest';
import type { MessagePart, ThreadMessage } from '../../types/thread.js';
import { cloudDocsIn, cloudNoteOf, cloudNotesIn } from '../cloud-docs.js';
import { DOC_BYTES, transcriptPage, TRANSCRIPT_PAGE_BYTES } from './transcript-page.js';

/** A turn is one message: what it showed its person is the last thing a page cuts. */

const call = (id: string, name: string, input: Record<string, unknown>, result: string, status: 'done' | 'error' = 'done'): MessagePart => ({ type: 'tool', id, name, input, result, status });
const reads = (n: number) => Array.from({ length: n }, (_, i) => call(`r${i}`, 'Read', { file_path: `/work/f${i}.ts` }, 'r'.repeat(8000)));
const artifact = (id: string, content: string, status?: 'error') => call(id, 'mcp__sideboard__present_artifact', { title: id, type: 'html', content, artifact_id: id }, '{"ok":true}', status);

function page(...parts: MessagePart[]) {
  const message: ThreadMessage = { id: 'm', role: 'assistant', text: 'Here is the report.', at: '2026-12-25T00:00:00Z', parts } as unknown as ThreadMessage;
  const { messages } = transcriptPage([message], { status: 'idle', lastError: null });
  expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThanOrEqual(TRANSCRIPT_PAGE_BYTES + 2);
  return messages;
}

describe('a turn larger than a page', () => {
  it('keeps the document whole and cuts the tool results', () => {
    const report = `<h1>Report</h1>${'p'.repeat(24_000)}`;
    const messages = page(...reads(30), artifact('report', report));
    expect(cloudDocsIn(messages)[0]!.content).toBe(report);
    expect(JSON.stringify(messages)).toContain('[…clipped…]');
    expect(messages[0]!.text).toBe('Here is the report.');
  });

  it('keeps a long note whole, under the id the journal has', () => {
    const input = { message: `Blocked: ${'n'.repeat(1490)}`, reason: 'blocked' };
    const messages = page(...reads(30), call('n', 'mcp__sideboard__notify_orchestrator', input, '{"ok":true}'));
    expect(cloudNotesIn(messages)).toEqual([cloudNoteOf('notify_orchestrator', input)]);
  });

  it('gives a mirrored chat’s oversized document most of the page', () => {
    const messages = page(...reads(3), artifact('big', 'b'.repeat(200_000)));
    expect(cloudDocsIn(messages)[0]!.content.length).toBeGreaterThan(140_000);
    expect(messages[0]!.text).toBe('Here is the report.');
  });

  it('cuts the older of two documents first', () => {
    const messages = page(artifact('old', 'o'.repeat(100_000)), artifact('new', 'n'.repeat(100_000)));
    const [older, newer] = cloudDocsIn(messages);
    expect(newer!.content).toBe('n'.repeat(100_000));
    expect(older!.content.length).toBeLessThan(60_000);
  });

  const say = (text: string): MessagePart => ({ type: 'text', text });
  const turnText = (...parts: MessagePart[]) => parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
  function said(...parts: MessagePart[]) {
    const message = { id: 'm', role: 'agent', text: turnText(...parts), ts: '2026-12-25T00:00:00Z', parts } as unknown as ThreadMessage;
    const [out] = transcriptPage([message], { status: 'idle', lastError: null }).messages;
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(TRANSCRIPT_PAGE_BYTES);
    const last = out!.parts!.at(-1)!;
    return { out: out!, reply: last.type === 'text' ? last.text : '' };
  }

  it('keeps the final reply whole after many calls and a large document', () => {
    const reply = `Done. ${'r'.repeat(3000)}`;
    const calls = Array.from({ length: 150 }, (_, i) => call(`c${i}`, 'Read', { file_path: `/work/f${i}.ts` }, 'r'.repeat(8000)));
    const page = said(say('Reading. '), ...calls, artifact('report', 'p'.repeat(100_000)), say(reply));
    expect(page.reply).toBe(reply);
    expect(page.out.text).toBe(`Reading. ${reply}`);
    expect(cloudDocsIn([page.out])[0]!.content).toHaveLength(100_000);
  });

  it('keeps the reply at the end of the text when earlier narration was long', () => {
    const reply = 'f'.repeat(20_000);
    const page = said(say('n'.repeat(200_000)), call('r', 'Read', {}, 'ok'), say(reply));
    expect(page.reply).toBe(reply);
    expect(page.out.text).toBe(`[…clipped…]\n${reply}`);
  });

  it('keeps an 8,000 character reply whole beside full shares of documents and notes', () => {
    const reply = 'y'.repeat(8000);
    const notes = Array.from({ length: 4 }, (_, i) => call(`n${i}`, 'mcp__sideboard__notify_orchestrator', { message: `${i}`.padEnd(1500, 'n') }, '{"ok":true}'));
    const page = said(say('n'.repeat(12_000)), ...reads(100), artifact('full', 'd'.repeat(DOC_BYTES - 1024)), ...notes, say(reply));
    expect(page.reply).toBe(reply);
    // The phone shows `text`: the earlier narration gives way there, not the reply.
    expect(page.out.text).toBe(`[…clipped…]\n${reply}`);
    expect(cloudDocsIn([page.out])[0]!.content).toHaveLength(DOC_BYTES - 1024);
    expect(cloudNotesIn([page.out])).toHaveLength(4);
  });

  it('cuts a replaced revision before the one that replaced it', () => {
    const messages = page(...['a', 'b', 'c'].map((c) => artifact('report', c.repeat(100_000))));
    expect(cloudDocsIn(messages).map((d) => d.content)).toEqual(['c'.repeat(100_000)]);
  });

  it('cuts a refused document like any other input', () => {
    const messages = page(artifact('refused', 'x'.repeat(400_000), 'error'), artifact('kept', 'k'.repeat(120_000)));
    expect(cloudDocsIn(messages).map((d) => [d.title, d.content.length])).toEqual([['kept', 120_000]]);
  });
});
