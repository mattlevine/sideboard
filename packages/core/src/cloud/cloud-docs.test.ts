import { describe, expect, it } from 'vitest';
import { cloudDocOf, cloudDocsIn, cloudNoteOf, docMarkdown, staticDocPage } from './cloud-docs.js';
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

  // How each harness names Sideboard's tool in a mirrored chat.
  it('reads the tool however the harness names it', () => {
    const input = { title: 'T', type: 'markdown', content: 'c' };
    for (const name of ['mcp__sideboard__present_artifact', 'sideboard_present_artifact', 'sideboard-present_artifact', 'sideboard/present_artifact', 'mcp_sideboard_present_artifact', 'present_artifact (sideboard MCP Server)']) {
      expect(cloudDocOf(name, input)?.title, name).toBe('T');
    }
    // Arguments nested under the tool's name, as Cursor and some ACP agents send them.
    expect(cloudDocOf('mcp', { toolName: 'present_artifact', providerIdentifier: 'sideboard', args: input })?.title).toBe('T');
    expect(cloudDocOf('call_mcp_tool', { ServerName: 'sideboard', ToolName: 'present_artifact', Arguments: input })?.title).toBe('T');
    expect(cloudNoteOf('sideboard_notify_orchestrator', { message: 'Stuck' })?.message).toBe('Stuck');
    for (const name of ['present_artifacts', 'representpresent_artifact', 'Bash']) expect(cloudDocOf(name, input), name).toBeNull();
  });

  it('replaces on an update that passes the returned id, and adds on an append', () => {
    const result = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ ok: true, content: '{"artifact_id":"no"}', artifact_id: 'art_1' }) }] });
    const call = (input: Record<string, unknown>, out?: string) => ({ parts: [{ ...tool('sideboard_present_artifact', input), ...(out ? { result: out } : {}) }] });
    // A Mac chat: the id is the one the first call returned.
    const docs = cloudDocsIn([call({ title: 'Plan', type: 'markdown', content: 'one' }, result), call({ title: 'Plan, again', type: 'markdown', content: 'two', artifact_id: 'art_1' })]);
    expect(docs.map((d) => [d.id, d.content])).toEqual([['artifact:art_1', 'two']]);

    const log = (content: string, mode?: string) => call({ title: 'L', type: 'log', content, artifact_id: 'l', ...(mode ? { mode } : {}) });
    expect(cloudDocsIn([log('a'), log('b', 'append'), log('c')])[0]!.content).toBe('a\nb\nc');
    expect(cloudDocsIn([log('a'), log('b', 'replace')])[0]!.content).toBe('b');
    expect(cloudDocsIn([log('a'), log('a\nb')])[0]!.content).toBe('a\nb');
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

describe('a diagram in a cloud document', () => {
  const md = (chart: string) => docMarkdown(cloudDocOf('present_artifact', { title: 't', type: 'markdown', content: `Before\n\n\`\`\`mermaid\n${chart}\n\`\`\`\n` })!);

  it('is drawn when nothing in it can fetch', () => {
    expect(md('flowchart LR\n  A[One<br/>line] --> B')).toContain('```mermaid');
  });

  it('is shown as its source when it could load something from elsewhere', () => {
    for (const chart of [
      'flowchart LR\n  A["<img src=\'https://example.com/x.png\'>"]',
      'flowchart LR\n  A@{ img: "https://example.com/x.png" }',
      'flowchart LR\n  A\n  style A background:url(//example.com/x.png)',
      'flowchart LR\n  A["`![x](https://example.com/x.png)`"]',
      'flowchart LR\n  A["#60;img src=x#62;"]',
    ]) {
      expect(md(chart)).toContain(`\`\`\`text\n${chart}`);
    }
  });
});

describe('cloud rows for what was shown', () => {
  const rows: Record<string, CloudRow> = {};
  const entry = (n: number, body: Record<string, unknown>) => ({ id: `e${n}`, at: n, kind: 'row', body: { workspace: 'w', chatId: 'c', ...body } }) as unknown as Parameters<typeof applyWorkspaceEntry>[1];

  it('keeps a few ids and no text, and tells the Lead of the note only', () => {
    for (let i = 0; i < 12; i++) expect(applyWorkspaceEntry(rows, entry(i, { presented: { id: `artifact:${i}`, kind: 'artifact', title: 'never kept' } }))).toBeNull();
    expect(applyWorkspaceEntry(rows, entry(20, { presented: { id: 'x', kind: 'program' } }))).toBeNull();
    expect(rows.w!.chats.c!.docs!.map((d) => d.id)).toEqual(Array.from({ length: 10 }, (_, i) => `artifact:${i + 2}`));
    expect(applyWorkspaceEntry(rows, entry(21, { note: { id: 'n', reason: 'blocked', message: 'never kept' } }))).toEqual({ id: 'e21', workspaceId: 'w', fact: 'sent you a note', chatId: 'c', noteId: 'n' });
    expect(JSON.stringify(rows)).not.toContain('never kept');
  });

  it('keeps a note from a chat an assistant started away from the Lead', () => {
    rows.w!.chats.c!.owner = 'connector:abc';
    expect(applyWorkspaceEntry(rows, entry(22, { note: { id: 'm', reason: 'blocked' } }))).toBeNull();
    expect(rows.w!.chats.c!.notes!.map((n) => n.id)).toEqual(['n', 'm']);
  });
});
