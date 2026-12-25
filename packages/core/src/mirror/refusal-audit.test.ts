import { describe, expect, it } from 'vitest';
import { acceptChunk } from './accept-chunk.js';
import { refusalAudit, refusalRecord, SESSION_RECORD_REFUSED } from './refusal-audit.js';
import { sessionAcceptOptions } from './session-accept.js';
import { chunkOf, useTmpDirs } from './testing/tmp-dirs.js';

const tmp = useTmpDirs();
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const main = `${ID}.jsonl`;
const rec = (o: object) => `${JSON.stringify(o)}\n`;
const SECRET = 'sk-ant-api03-THIS-IS-A-SECRET';

type Logged = { event: string; data: Record<string, unknown> };
const recorder = () => {
  const logged: Logged[] = [];
  return { logged, audit: (event: string, data: Record<string, unknown>) => void logged.push({ event, data }) };
};

describe('refusalAudit: what the host logs of a session record it turned away', () => {
  it('writes the harness, the file name, the type name and the reason, and the CLI version when it has one', async () => {
    const root = await tmp();
    const { logged, audit } = recorder();
    const opts = sessionAcceptOptions('claude', ID, refusalAudit(audit as never, { cli: '2.1.358' }));
    const result = await acceptChunk(root, chunkOf(main, '', rec({ type: 'file-history-snapshot', messageId: 'x' })), opts);
    expect(result).toMatchObject({ status: 'refused', reason: 'unsafe record', recordType: 'file-history-snapshot' });
    expect(logged).toEqual([
      {
        event: SESSION_RECORD_REFUSED,
        data: { harness: 'claude', file: main, recordType: 'file-history-snapshot', why: expect.stringContaining('line 1 is a "file-history-snapshot" record'), cli: '2.1.358' },
      },
    ]);
  });

  it('leaves out the CLI version when there is none, and the record type when the line had none', async () => {
    const root = await tmp();
    const { logged, audit } = recorder();
    await acceptChunk(root, chunkOf(main, '', 'junk\n'), sessionAcceptOptions('claude', ID, refusalAudit(audit as never)));
    expect(logged).toEqual([{ event: SESSION_RECORD_REFUSED, data: { harness: 'claude', file: main, why: 'line 1 is not JSON' } }]);
  });

  it('names a subagent\'s file by its own name, not by the folder it is in', async () => {
    const root = await tmp();
    const { logged, audit } = recorder();
    await acceptChunk(root, chunkOf(`${ID}/subagents/agent-a1b2.jsonl`, '', rec({ type: 'worktree-state' })), sessionAcceptOptions('claude', ID, refusalAudit(audit as never)));
    expect(logged[0]!.data.file).toBe('agent-a1b2.jsonl');
    expect(JSON.stringify(logged)).not.toContain(ID);
  });

  it('never holds anything of a refused line: not its values, not a field name it made up, not the folder it was in', async () => {
    const root = await tmp();
    const { logged, audit } = recorder();
    const opts = sessionAcceptOptions('claude', ID, refusalAudit(audit as never, { cli: '2.1.347' }));
    const user = rec({ type: 'user', message: { role: 'user', content: `a message that may hold ${SECRET}` } });
    const lines = [
      rec({ type: 'file-history-delta', trackingPath: `/Users/someone/${SECRET}`, backup: { backupFileName: null, realParentDir: `/Users/someone/${SECRET}`, version: 1 } }),
      rec({ type: 'data-flow-records', v: 1, sessionId: ID, records: [{ tool_name: `with spaces ${SECRET}` }] }),
      rec({ type: 'data-flow-records', v: 1, sessionId: ID, records: [{ [`made-up-${SECRET}`]: `/Users/someone/${SECRET}` }] }),
      rec({ type: 'data-flow-incomplete', v: 1, sessionId: ID, codes: [`${SECRET}`] }),
      rec({ type: 'worktree-state', worktreeSession: { worktreePath: `/Users/someone/${SECRET}` } }),
      rec({ type: 'data-flow-records', v: 1, sessionId: `/${SECRET}`, records: [] }),
    ];
    for (const line of lines) {
      const r = await acceptChunk(root, chunkOf(main, '', user + line), opts);
      expect(r, line.slice(0, 40)).toMatchObject({ status: 'refused', reason: 'unsafe record' });
    }
    expect(logged).toHaveLength(lines.length);
    const text = JSON.stringify(logged);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('/Users/someone');
    expect(text).not.toContain('made-up');
    expect(text).not.toContain(root);
    // The record carries exactly the named fields.
    for (const { data } of logged) expect(Object.keys(data).sort()).toEqual(['cli', 'file', 'harness', 'recordType', 'why']);
  });

  it('cuts and cleans the names it is given, so a log line stays a log line', () => {
    const { data } = refusalRecord({ harness: 'claude', path: `${'a/'.repeat(5)}${'n'.repeat(200)} x\n.jsonl`, recordType: 'T'.repeat(100), why: 'w'.repeat(1000) }, { cli: '1.2.3 (Claude Code)\nextra' });
    expect(String(data.file)).toHaveLength(80);
    expect(String(data.file)).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(String(data.recordType)).toHaveLength(40);
    expect(String(data.why)).toHaveLength(300);
    expect(data.cli).toBe('1.2.3??Claude?Code??extra');
  });

  it('logs once per chunk turned away, and nothing for a chunk that is taken', async () => {
    const root = await tmp();
    const { logged, audit } = recorder();
    const opts = sessionAcceptOptions('claude', ID, refusalAudit(audit as never));
    const ok = rec({ type: 'user', message: { role: 'user', content: 'hi' } });
    expect(await acceptChunk(root, chunkOf(main, '', ok), opts)).toMatchObject({ status: 'accepted' });
    expect(logged).toEqual([]);
    await acceptChunk(root, chunkOf(main, ok, rec({ type: 'file-history-snapshot' })), opts);
    await acceptChunk(root, chunkOf(main, ok, rec({ type: 'file-history-delta' })), opts);
    expect(logged.map((l) => l.data.recordType)).toEqual(['file-history-snapshot', 'file-history-delta']);
  });
});
