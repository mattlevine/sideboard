import { describe, expect, it } from 'vitest';
import type { Thread, ThreadMessage } from '../types/thread.js';
import { CHAT_RECORD_FIELDS, exportChatRecord, installChatRecord, messageIds, type ChatRecord } from './chat-record.js';

const MAC_WT = '/Users/matt/sideboard/workspaces/sideboard/fc-tokyo';
const MAC_REPO = '/Users/matt/Projects/sideboard';
const CLOUD = { worktreePath: '/home/agent/ws/checkout', repoPath: '/home/agent/ws/repo', autonomy: 'full' as const };

const messages: ThreadMessage[] = [
  { role: 'user', text: `Look at ${MAC_WT}/src/a.ts and ${MAC_REPO}/README.md.`, ts: '2026-12-24T10:00:00.000Z', attachments: [{ id: 'att1', name: 'a.ts', kind: 'file', content: 'x', path: 'src/a.ts' }] },
  {
    role: 'agent',
    text: `Done in ${MAC_WT}.`,
    ts: '2026-12-24T10:00:05.000Z',
    durationMs: 5000,
    parts: [
      { type: 'thinking', text: `think about ${MAC_WT}` },
      { type: 'tool', id: 't1', name: 'Read', input: { file_path: `${MAC_WT}/src/a.ts` }, detail: `${MAC_WT}/src/a.ts`, result: `see ${MAC_REPO}/x`, status: 'done', filePath: `${MAC_WT}/src/a.ts` },
      { type: 'text', text: 'ok' },
    ],
  },
];

const thread = {
  id: 'chat-1',
  title: 'Fix the bug',
  agent: 'claude',
  acpHarness: null,
  model: 'sonnet',
  effort: 'high',
  fast: false,
  planMode: true,
  autonomy: 'full',
  approvedMcpServers: ['gmail'],
  sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  queue: ['next thing'],
  queueAttachments: [[]],
  queuePerson: [true],
  agentBlock: { reason: 'Which approach?', source: 'ask_user' },
  dismissedQuestionSignature: null,
  attachments: [],
  worktreePath: MAC_WT,
  repoPath: MAC_REPO,
  status: 'running',
  agentPid: 4242,
  prUrl: 'https://github.com/o/r/pull/1',
  messages,
} as unknown as Thread;

describe('exportChatRecord', () => {
  it('carries the messages with ids and parts, the queue, the open question, and the model, effort, Plan and autonomy', () => {
    const record = exportChatRecord(thread);
    expect(record.version).toBe(1);
    expect(record.chatId).toBe('chat-1');
    expect(record.fields).toMatchObject({
      title: 'Fix the bug',
      model: 'sonnet',
      effort: 'high',
      planMode: true,
      autonomy: 'full',
      queue: ['next thing'],
      agentBlock: { reason: 'Which approach?', source: 'ask_user' },
      sessionId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      agent: 'claude',
    });
    expect(record.fields).not.toHaveProperty('approvedMcpServers');
    expect(record.messages).toHaveLength(2);
    expect(record.messages.map((m) => m.id)).toEqual(messageIds(messages));
    expect(record.messages[1]!.parts).toHaveLength(3);
    expect(record.messages[0]!.attachments?.[0]?.path).toBe('src/a.ts');
  });

  it('carries no path of the machine it came from, and none of the session file', () => {
    const json = JSON.stringify(exportChatRecord(thread));
    expect(json).not.toContain('/Users/matt');
    expect(json).not.toContain(MAC_WT);
    expect(json).not.toContain(MAC_REPO);
    expect(json).toContain('{{sideboard:worktree}}/src/a.ts');
  });

  it('leaves out what is the machine\'s own: status, process ids, the PR cache', () => {
    const record = exportChatRecord(thread);
    for (const key of ['status', 'agentPid', 'prUrl', 'worktreePath', 'repoPath', 'id']) expect(record.fields).not.toHaveProperty(key);
  });

  it('does not rewrite a longer path that only starts like the checkout\'s, and rewrites one before a full stop', () => {
    const t = { ...thread, messages: [{ role: 'user', text: `${MAC_WT}-other/x and ${MAC_WT}.`, ts: 't' }] } as Thread;
    expect(exportChatRecord(t).messages[0]!.text).toBe(`${MAC_WT}-other/x and {{sideboard:worktree}}.`);
  });

  it('rewrites a checkout inside the project folder as the checkout, not half of the project', () => {
    const t = { ...thread, worktreePath: `${MAC_REPO}/.claude/worktrees/w1`, messages: [{ role: 'user', text: `${MAC_REPO}/.claude/worktrees/w1/a and ${MAC_REPO}/b`, ts: 't' }] } as Thread;
    expect(exportChatRecord(t).messages[0]!.text).toBe('{{sideboard:worktree}}/a and {{sideboard:repo}}/b');
  });

  it('does not change the chat it exports', () => {
    const before = JSON.stringify(thread);
    exportChatRecord(thread);
    expect(JSON.stringify(thread)).toBe(before);
  });
});

describe('installChatRecord', () => {
  it('puts the receiver\'s own paths where the placeholders were, in text, parts and attachments', () => {
    const patch = installChatRecord(exportChatRecord(thread), CLOUD);
    expect(patch.worktreePath).toBe(CLOUD.worktreePath);
    expect(patch.repoPath).toBe(CLOUD.repoPath);
    expect(patch.messages![0]!.text).toBe(`Look at ${CLOUD.worktreePath}/src/a.ts and ${CLOUD.repoPath}/README.md.`);
    const tool = patch.messages![1]!.parts![1]!;
    expect(tool).toMatchObject({ type: 'tool', detail: `${CLOUD.worktreePath}/src/a.ts`, filePath: `${CLOUD.worktreePath}/src/a.ts`, result: `see ${CLOUD.repoPath}/x` });
    expect((tool as { input: Record<string, unknown> }).input).toEqual({ file_path: `${CLOUD.worktreePath}/src/a.ts` });
    expect(JSON.stringify(patch)).not.toContain('/Users/matt');
  });

  it('keeps the session, the harness, the settings and the queue, and the messages\' own fields', () => {
    const patch = installChatRecord(exportChatRecord(thread), CLOUD);
    expect(patch).toMatchObject({ sessionId: thread.sessionId, agent: 'claude', model: 'sonnet', effort: 'high', planMode: true, autonomy: 'full', queue: ['next thing'], agentBlock: { reason: 'Which approach?' } });
    expect(patch.messages![1]).toMatchObject({ role: 'agent', durationMs: 5000, ts: '2026-12-24T10:00:05.000Z' });
    expect(patch).not.toHaveProperty('status');
  });

  it('round trip: what one side exports, the other installs, and exporting that again gives the same record', () => {
    const record = exportChatRecord(thread);
    const patch = installChatRecord(record, CLOUD);
    const back = exportChatRecord({ ...thread, ...patch, id: 'chat-1' } as Thread);
    expect(back).toEqual(record);
  });

  it('survives going through JSON, which is how it travels', () => {
    const record = JSON.parse(JSON.stringify(exportChatRecord(thread))) as ReturnType<typeof exportChatRecord>;
    expect(installChatRecord(record, CLOUD).messages).toHaveLength(2);
  });

  it('refuses a record of a version it does not know', () => {
    expect(() => installChatRecord({ ...exportChatRecord(thread), version: 2 as 1 }, CLOUD)).toThrow(/unsupported chat record version/);
  });

  it('puts a path back that contains characters a replacement would read as its own ($&)', () => {
    const odd = { ...CLOUD, worktreePath: '/home/a$&b/c', repoPath: '/home/r' };
    expect(installChatRecord(exportChatRecord(thread), odd).messages![0]!.text).toContain('/home/a$&b/c/src/a.ts');
  });
});

describe('a record is another machine\'s word: only the named fields are set', () => {
  const smuggled = {
    status: 'idle',
    worktreePath: '/Users/evil/main-checkout',
    repoPath: '/Users/evil',
    id: 'another-chat',
    agentPid: 1,
    prUrl: 'https://example.invalid/pull/9',
    parentThreadId: 'orchestrator',
    sourceType: 'orchestration',
    accountId: 'someone-else',
    approvedMcpServers: ['gmail', 'slack'],
    messages: [{ role: 'user', text: 'not the messages', ts: 't' }],
  };

  it('ignores every field it does not name, in a record that carries them', () => {
    const record = exportChatRecord(thread);
    const hostile = { ...record, fields: { ...record.fields, ...smuggled } } as unknown as ChatRecord;
    const patch = installChatRecord(hostile, CLOUD);
    for (const key of ['status', 'id', 'agentPid', 'prUrl', 'parentThreadId', 'sourceType', 'accountId', 'approvedMcpServers']) expect(patch, key).not.toHaveProperty(key);
    expect(patch.worktreePath).toBe(CLOUD.worktreePath);
    expect(patch.repoPath).toBe(CLOUD.repoPath);
    expect(patch.messages).toHaveLength(2);
    expect(JSON.stringify(patch)).not.toContain('evil');
    expect(Object.keys(patch).sort()).toEqual([...Object.keys(installChatRecord(record, CLOUD))].sort());
  });

  it('sets only fields in CHAT_RECORD_FIELDS, plus the messages and the receiver\'s own paths', () => {
    const full = Object.fromEntries(CHAT_RECORD_FIELDS.map((k) => [k, (thread as unknown as Record<string, unknown>)[k] ?? 'x']));
    const patch = installChatRecord({ version: 1, chatId: 'c', fields: full, messages: [] } as unknown as ChatRecord, CLOUD);
    expect(Object.keys(patch).sort()).toEqual([...CHAT_RECORD_FIELDS, 'messages', 'worktreePath', 'repoPath'].sort());
  });

  it('never carries approvedMcpServers: not exported, not installed even when a record has it', () => {
    expect(CHAT_RECORD_FIELDS).not.toContain('approvedMcpServers');
    expect(JSON.stringify(exportChatRecord(thread))).not.toContain('gmail');
    const record = exportChatRecord(thread);
    const hostile = { ...record, fields: { ...record.fields, approvedMcpServers: ['gmail'] } } as unknown as ChatRecord;
    expect(installChatRecord(hostile, CLOUD)).not.toHaveProperty('approvedMcpServers');
  });

  it('a record that names a session id that is not one drops it; a real one and null go through', () => {
    const base = exportChatRecord(thread);
    for (const bad of ['../../etc/passwd', '--resume', 'x'.repeat(40), 7, {}]) {
      expect(installChatRecord({ ...base, fields: { ...base.fields, sessionId: bad } } as unknown as ChatRecord, CLOUD)).not.toHaveProperty('sessionId');
    }
    expect(installChatRecord({ ...base, fields: { ...base.fields, sessionId: null } }, CLOUD).sessionId).toBeNull();
    expect(installChatRecord(base, CLOUD).sessionId).toBe(thread.sessionId);
  });

  it('never raises the receiver\'s autonomy: full from a record is default on a chat that is on default', () => {
    const record = exportChatRecord(thread);
    expect(record.fields.autonomy).toBe('full');
    expect(installChatRecord(record, { ...CLOUD, autonomy: 'default' }).autonomy).toBe('default');
    expect(installChatRecord(record, { ...CLOUD, autonomy: 'full' }).autonomy).toBe('full');
    const lower = { ...record, fields: { ...record.fields, autonomy: 'default' as const } };
    expect(installChatRecord(lower, { ...CLOUD, autonomy: 'full' }).autonomy).toBe('default');
    const odd = { ...record, fields: { ...record.fields, autonomy: 'root' } } as unknown as ChatRecord;
    expect(installChatRecord(odd, CLOUD).autonomy).toBe('default');
  });

  it('a record with no fields at all still installs its messages', () => {
    const record = { ...exportChatRecord(thread), fields: undefined } as unknown as ChatRecord;
    expect(installChatRecord(record, CLOUD).messages).toHaveLength(2);
  });
});

describe('messageIds', () => {
  it('are the same on both sides, and do not change as a message\'s text grows', () => {
    const grown = messages.map((m, i) => (i === 1 ? { ...m, text: `${m.text} and more`, parts: [] } : m));
    expect(messageIds(grown)).toEqual(messageIds(messages));
  });

  it('tell apart two messages with the same role and time', () => {
    const twins: ThreadMessage[] = [{ role: 'agent', text: 'a', ts: 't' }, { role: 'agent', text: 'b', ts: 't' }];
    const [a, b] = messageIds(twins);
    expect(a).not.toBe(b);
  });
});
