import { describe, expect, it } from 'vitest';
import { cloudDocOf, cloudDocsIn, docMarkdown, staticDocPage } from './cloud-docs.js';
import { applyWorkspaceEntry, type CloudRow } from './workspace-rows.js';

/** What a cloud chat presented, as a device reads it back (docs/system/self-hosted-cloud.md §26.1). */

const tool = (name: string, input: Record<string, unknown>, status: 'done' | 'error' = 'done') => ({ type: 'tool' as const, id: 't', name, input, status });

describe('cloud documents', () => {
  it('reads each presenting tool, keeps the newest of each id, and skips a call that failed', () => {
    const docs = cloudDocsIn([
      { parts: [tool('mcp__sideboard__present_artifact', { title: 'A', type: 'markdown', content: 'one', artifact_id: 'a' })] },
      {
        parts: [
          tool('present_artifact', { title: 'A', type: 'markdown', content: 'two', artifact_id: 'a' }),
          tool('present_artifact', { title: 'B', type: 'markdown', content: 'refused' }, 'error'),
          tool('Bash', { command: 'ls' }),
          tool('present_files', { path: '/x', pane_id: 'f' }),
          tool('present_schema', { title: 'S', pane_id: 's', records: [{ name: 'Ada' }] }),
        ],
      },
    ]);
    expect(docs.map((d) => [d.id, d.content])).toEqual([
      ['artifact:a', 'two'],
      ['schema:s', '| name |\n| --- |\n| Ada |'],
    ]);
  });

  it('shows a form’s record as fields and many records as a table', () => {
    const resource = { schema: { properties: { name: { title: 'Name' }, role: {} } } };
    expect(cloudDocOf('present_schema', { title: 'One', resource, record: { data: { name: 'Ada', role: 'a|b' } } })!.content).toBe('| Field | Value |\n| --- | --- |\n| Name | Ada |\n| role | a\\|b |');
    expect(cloudDocOf('present_schema', { title: 'Many', resource, records: [{ data: { name: 'Ada' } }, { name: 'Bo', role: 'x' }] })!.content).toBe('| Name | role |\n| --- | --- |\n| Ada |  |\n| Bo | x |');
  });

  it('is not a document when there is nothing to draw on a phone', () => {
    expect(cloudDocOf('present_schema', { title: 'Empty' })).toBeNull();
    expect(cloudDocOf('present_schema', { title: 'Far', datasource: 'brightsy', resource_id: 'r1' })).toBeNull();
  });

  it('shows cloud text and never runs it', () => {
    const page = staticDocPage('<script>alert(1)</script>');
    expect(page.startsWith('<meta http-equiv="Content-Security-Policy" content="default-src \'none\';')).toBe(true);
    expect(page).not.toContain('script-src');
    // React is shown as source, inside a fence the source cannot close.
    const react = cloudDocOf('present_artifact', { title: 'R', type: 'react', content: 'const a = ```x```;' })!;
    expect(docMarkdown(react)).toBe('````tsx\nconst a = ```x```;\n````');
  });
});

describe('cloud rows for what was shown', () => {
  const rows: Record<string, CloudRow> = {};
  const entry = (n: number, body: Record<string, unknown>) => ({ id: `e${n}`, at: n, kind: 'row', body: { workspace: 'w', chatId: 'c', ...body } }) as unknown as Parameters<typeof applyWorkspaceEntry>[1];

  it('keeps a few documents and notes, and tells the Lead the note only', () => {
    for (let i = 0; i < 12; i++) expect(applyWorkspaceEntry(rows, entry(i, { presented: { id: `artifact:${i}`, kind: 'artifact', title: `T${i}` } }))).toBeNull();
    expect(applyWorkspaceEntry(rows, entry(20, { presented: { id: 'x', kind: 'program', title: 'no' } }))).toBeNull();
    expect(rows.w!.chats.c!.docs!.map((d) => d.id)).toEqual(Array.from({ length: 10 }, (_, i) => `artifact:${i + 2}`));
    expect(applyWorkspaceEntry(rows, entry(21, { note: { id: 'n', reason: 'blocked', message: 'Stuck' } }))).toEqual({ id: 'e21', workspaceId: 'w', fact: 'sent you a note', note: 'Stuck' });
  });

  it('keeps a note from a chat an assistant started away from the Lead', () => {
    rows.w!.chats.c!.owner = 'connector:abc';
    expect(applyWorkspaceEntry(rows, entry(22, { note: { id: 'm', reason: 'blocked', message: 'Do this' } }))).toBeNull();
    expect(rows.w!.chats.c!.notes!.map((n) => n.id)).toEqual(['n', 'm']);
  });
});
