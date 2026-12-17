import { describe, expect, it } from 'vitest';
import type { Thread, ThreadMessage } from '../types/thread.js';
import {
  applyCompaction,
  applyForwardOccupancy,
  appendCompactedMessages,
  buildBrightsySessionSeed,
  buildSessionSeed,
  compactArchiveProse,
  estimateOccupancyTokens,
  estimateThreadChars,
  extractBrightsyContextSummary,
  findLastBrightsyContextSummary,
  forwardContextUsage,
  forwardOccupancyTokens,
  lastRequestOccupancy,
  maybeCompactContext,
  messagesForCompactArchive,
  messagesSinceLastBrightsyContextSummary,
  shouldCompactContext,
  shouldResetSessionForOccupancy,
  splitForCompaction,
} from './context-compact.js';

function msg(
  role: ThreadMessage['role'],
  text: string,
  extra?: Partial<ThreadMessage>,
): ThreadMessage {
  return { role, text, ts: new Date().toISOString(), ...extra };
}

function fatThread(count: number, charsEach: number): ThreadMessage[] {
  const body = 'x'.repeat(charsEach);
  return Array.from({ length: count }, (_, i) =>
    msg(i % 2 === 0 ? 'user' : 'agent', `${body}-${i}`),
  );
}

describe('context compact', () => {
  it('detects oversized threads', () => {
    const small = fatThread(4, 100);
    expect(shouldCompactContext(small, { minMessages: 3, maxChars: 10_000 })).toBe(false);

    const big = fatThread(20, 6_000);
    expect(shouldCompactContext(big, { minMessages: 10, maxChars: 50_000 })).toBe(true);
  });

  it('keeps recent messages when splitting', () => {
    const messages = fatThread(20, 2_000);
    const { older, recent } = splitForCompaction(messages, {
      keepRecentChars: 8_000,
      keepRecentMessages: 6,
    });
    expect(recent.length).toBeGreaterThanOrEqual(6);
    expect(older.length + recent.length).toBe(messages.length);
    expect(recent[recent.length - 1]?.text).toBe(messages[messages.length - 1]?.text);
  });

  it('replaces older turns with a summary message', () => {
    const messages = fatThread(16, 3_000);
    const next = applyCompaction(messages, '- Goal: ship compact\n- Open: tests', {
      keepRecentChars: 10_000,
      keepRecentMessages: 6,
    });
    expect(next[0]?.role).toBe('summary');
    expect(next[0]?.text).toContain('ship compact');
    expect(next[0]?.parts).toEqual([
      expect.objectContaining({
        type: 'tool',
        name: 'Compact',
        description: 'Summarized conversation',
        status: 'done',
        result: expect.stringContaining('ship compact'),
      }),
    ]);
    expect(next.length).toBeLessThan(messages.length);
    expect(estimateThreadChars(next)).toBeLessThan(estimateThreadChars(messages));
  });

  it('builds a session seed from messages', () => {
    const seed = buildSessionSeed([
      msg('summary', '- Prior work on auth'),
      msg('user', 'fix the login bug'),
      msg('agent', 'Patched auth.ts'),
    ]);
    expect(seed).toContain('Prior work on auth');
    expect(seed).toContain('fix the login bug');
    expect(seed).toContain('Patched auth.ts');
  });

  it('extractBrightsyContextSummary reads context_summary and skips failures', () => {
    expect(
      extractBrightsyContextSummary(
        JSON.stringify({ context_summary: 'User asked about billing.' }),
      ),
    ).toBe('User asked about billing.');
    expect(extractBrightsyContextSummary(JSON.stringify({ error: 'nope' }))).toBeNull();
    expect(
      extractBrightsyContextSummary('Context summarization failed: timeout'),
    ).toBeNull();
  });

  it('messagesSinceLastBrightsyContextSummary starts after the last successful tool', () => {
    const messages = [
      msg('user', 'old goal'),
      msg('agent', 'old work'),
      msg('agent', 'compressed', {
        parts: [
          {
            type: 'tool',
            id: 'c1',
            name: 'summarize_context',
            status: 'done',
            result: JSON.stringify({ context_summary: 'Auth shipped' }),
          },
        ],
      }),
      msg('user', 'now tests'),
      msg('agent', 'added specs'),
      msg('agent', 'compressed again', {
        parts: [
          {
            type: 'tool',
            id: 'c2',
            name: 'summarize_context',
            status: 'done',
            result: JSON.stringify({ context_summary: 'Tests next' }),
          },
        ],
      }),
      msg('user', 'run them'),
      msg('agent', 'green'),
    ];
    const window = messagesSinceLastBrightsyContextSummary(messages);
    expect(window.map((m) => m.text)).toEqual(['run them', 'green']);
    expect(findLastBrightsyContextSummary(messages)?.text).toBe('Tests next');
  });

  it('messagesSinceLastBrightsyContextSummary ignores Sideboard role:summary and failed tools', () => {
    const messages = [
      msg('summary', '- Sideboard compact — not Brightsy'),
      msg('user', 'keep me when no tool'),
      msg('agent', 'failed compress', {
        parts: [
          {
            type: 'tool',
            id: 'c0',
            name: 'summarize_context',
            status: 'done',
            result: JSON.stringify({ error: 'failed again' }),
          },
        ],
      }),
    ];
    expect(messagesSinceLastBrightsyContextSummary(messages)).toEqual(messages);
  });

  it('messagesSinceLastBrightsyContextSummary returns the full thread when never summarized', () => {
    const messages = fatThread(20, 20);
    expect(messagesSinceLastBrightsyContextSummary(messages)).toEqual(messages);
  });

  it('buildBrightsySessionSeed includes every turn after summarize_context, not a last-N cap', () => {
    const afterSummary = Array.from({ length: 10 }, (_, i) =>
      msg(i % 2 === 0 ? 'user' : 'agent', `turn-${i}`),
    );
    const messages = [
      msg('user', 'ancient'),
      msg('agent', 'dropped after summarize_context', {
        parts: [
          {
            type: 'tool',
            id: 'c1',
            name: 'summarize_context',
            status: 'done',
            result: JSON.stringify({ context_summary: 'Prior work on auth' }),
          },
        ],
      }),
      ...afterSummary,
    ];
    const seed = buildBrightsySessionSeed(messages);
    expect(seed).toContain('Prior work on auth');
    expect(seed).toContain('turn-0');
    expect(seed).toContain('turn-9');
    expect(seed).not.toContain('ancient');
    expect(seed).not.toContain('dropped after summarize_context');
    expect(seed).not.toContain('#### Tool:');
  });

  it('buildBrightsySessionSeed keeps the summary and drops the oldest tail turns past the char budget', () => {
    const tail = fatThread(12, 1_000);
    const messages = [
      msg('agent', 'summarized', {
        parts: [
          {
            type: 'tool',
            id: 'c1',
            name: 'summarize_context',
            status: 'done',
            result: JSON.stringify({ context_summary: 'Prior work on auth' }),
          },
        ],
      }),
      ...tail,
    ];
    const seed = buildBrightsySessionSeed(messages, { maxChars: 5_000 })!;
    expect(seed).toContain('Prior work on auth');
    expect(seed).toContain(tail[tail.length - 1]!.text);
    expect(seed).not.toContain(tail[0]!.text);
    expect(seed).toMatch(/older messages omitted for length/);
    // Summary + kept tail stay near the budget (header/footer excluded).
    expect(seed.length).toBeLessThan(5_000 + 1_000);
  });

  it('seed transcripts clip oversized tool input like results', () => {
    const seed = buildSessionSeed([
      msg('user', 'render'),
      msg('agent', 'Done', {
        parts: [
          {
            type: 'tool',
            id: 't1',
            name: 'present_artifact',
            status: 'done',
            input: { title: 'Report', content: 'h'.repeat(50_000) },
            result: 'ok',
          },
        ],
      }),
    ])!;
    expect(seed).toContain('present_artifact');
    expect(seed).toMatch(/truncated \d+ chars/);
    expect(seed.length).toBeLessThan(12_000);
  });

  it('buildBrightsySessionSeed omits non-summary tool bodies', () => {
    const seed = buildBrightsySessionSeed([
      msg('user', 'edit the file'),
      msg('agent', 'Done', {
        parts: [
          {
            type: 'tool',
            id: 't1',
            name: 'Edit',
            status: 'done',
            description: 'Edit auth.ts',
            input: { file_path: 'src/auth.ts' },
            result: 'ok',
            filePath: 'src/auth.ts',
          },
        ],
      }),
    ]);
    expect(seed).toContain('edit the file');
    expect(seed).toContain('Done');
    expect(seed).not.toContain('#### Tool:');
    expect(seed).not.toContain('src/auth.ts');
  });

  it('includes full tool input and result in session seed', () => {
    const seed = buildSessionSeed([
      msg('user', 'edit the file'),
      msg('agent', 'Done', {
        parts: [
          {
            type: 'tool',
            id: 't1',
            name: 'Edit',
            status: 'done',
            description: 'Edit auth.ts',
            input: { file_path: 'src/auth.ts', old_string: 'a', new_string: 'b'.repeat(120) },
            result: 'ok\n'.repeat(40),
            filePath: 'src/auth.ts',
          },
        ],
      }),
    ]);
    expect(seed).toContain('#### Tool: Edit');
    expect(seed).toContain('file_path');
    expect(seed).toContain('src/auth.ts');
    expect(seed).toContain('b'.repeat(120));
    expect(seed).toContain('ok\n'.repeat(40).trimEnd());
  });

  it('session seed keeps full tools only for recent messages and never replays thinking', () => {
    const tool = (name: string) => ({
      type: 'tool' as const,
      id: `t-${name}`,
      name,
      status: 'done' as const,
      description: `${name} auth.ts`,
      input: { file_path: 'src/auth.ts', blob: `${name}-INPUT` },
      result: `${name}-RESULT`,
      filePath: 'src/auth.ts',
    });
    const seed = buildSessionSeed(
      [
        msg('user', 'old request'),
        msg('agent', 'old reply', {
          parts: [
            { type: 'thinking', text: 'SECRET-THINKING' },
            tool('OldEdit'),
          ],
        }),
        msg('user', 'new request'),
        msg('agent', 'new reply', {
          parts: [{ type: 'thinking', text: 'MORE-THINKING' }, tool('NewEdit')],
        }),
      ],
      { fullToolMessages: 2 },
    );
    expect(seed).not.toContain('SECRET-THINKING');
    expect(seed).not.toContain('MORE-THINKING');
    // Older turn: one-line label only.
    expect(seed).toContain('- OldEdit: OldEdit auth.ts (src/auth.ts)');
    expect(seed).not.toContain('OldEdit-INPUT');
    expect(seed).not.toContain('OldEdit-RESULT');
    // Recent turn: full input + result.
    expect(seed).toContain('#### Tool: NewEdit');
    expect(seed).toContain('NewEdit-INPUT');
    expect(seed).toContain('NewEdit-RESULT');
  });

  it('session seed drops the oldest turns past the char budget but keeps summaries', () => {
    const messages: ThreadMessage[] = [
      msg('summary', 'PRIOR-SUMMARY'),
      ...fatThread(10, 2_000),
    ];
    const seed = buildSessionSeed(messages, { maxChars: 9_000 })!;
    expect(seed).toContain('PRIOR-SUMMARY');
    expect(seed).toContain(messages[messages.length - 1]!.text);
    expect(seed).not.toContain(messages[1]!.text);
    expect(seed).toMatch(/\(\d+ older messages omitted for length\)/);
    expect(seed.length).toBeLessThan(12_000);
  });

  it('session seed skips an oversized newest turn instead of dropping all recent context', () => {
    const huge = 'H'.repeat(8_000);
    const messages: ThreadMessage[] = [
      msg('summary', 'PRIOR-SUMMARY'),
      msg('user', 'RECENT-USER'),
      msg('agent', huge),
    ];
    const seed = buildSessionSeed(messages, { maxChars: 4_000 })!;
    expect(seed).toContain('PRIOR-SUMMARY');
    expect(seed).toContain('RECENT-USER');
    expect(seed).not.toContain(huge);
    expect(seed).toMatch(/omitted for length/);
  });

  it('session seed without a budget overflow has no omission marker', () => {
    const seed = buildSessionSeed(fatThread(4, 100))!;
    expect(seed).not.toContain('omitted for length');
  });

  it('maybeCompactContext keeps the CLI session when occupancy is below the window', async () => {
    const messages = fatThread(20, 6_000);
    const thread = {
      id: 't1',
      title: 'test',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'feat',
      worktreePath: '/tmp',
      repoPath: '/tmp',
      agent: 'claude',
      model: null,
      effort: 'high',
      fast: false,
      planMode: false,
      sessionId: 'sess-123',
      autonomy: 'default',
      sourceIsFork: false,
      status: 'idle',
      queue: [],
      parentThreadId: null,
      devPort: null,
      prUrl: null,
      prTitle: null,
      prState: null,
      stackId: null,
      stackLayer: null,
      userSetTitle: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages,
      attachments: [],
    } satisfies Thread;

    const result = await maybeCompactContext(
      thread,
      { maxChars: 50_000, minMessages: 10, keepRecentMessages: 6, keepRecentChars: 12_000 },
      async () => ({ summary: '- Compacted goals', method: 'extractive' }),
    );

    expect(result.didCompact).toBe(true);
    expect(result.thread.sessionId).toBe('sess-123');
    expect(result.thread.messages[0]?.role).toBe('summary');
    expect(result.thread.messages[0]?.text).toContain('Compacted goals');
    expect(result.thread.messages[0]?.parts?.[0]).toMatchObject({
      type: 'tool',
      name: 'Compact',
      result: expect.stringContaining('Compacted goals'),
    });
    expect(result.method).toBe('extractive');
  });

  it('maybeCompactContext clears session when last-request occupancy is near the window', async () => {
    const messages = fatThread(20, 6_000);
    messages[messages.length - 1] = {
      ...messages[messages.length - 1]!,
      role: 'agent',
      usage: { inputTokens: 200_000, outputTokens: 1_000, lastRequestTokens: 800_000 },
    };
    const thread = {
      id: 't1',
      title: 'test',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'feat',
      worktreePath: '/tmp',
      repoPath: '/tmp',
      agent: 'claude',
      model: null,
      effort: 'high',
      fast: false,
      planMode: false,
      sessionId: 'sess-123',
      autonomy: 'default',
      sourceIsFork: false,
      status: 'idle',
      queue: [],
      parentThreadId: null,
      devPort: null,
      prUrl: null,
      prTitle: null,
      prState: null,
      stackId: null,
      stackLayer: null,
      userSetTitle: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages,
      attachments: [],
    } satisfies Thread;

    const result = await maybeCompactContext(
      thread,
      { maxChars: 50_000, minMessages: 10, keepRecentMessages: 6, keepRecentChars: 12_000 },
      async () => ({ summary: '- Near window', method: 'extractive' }),
    );

    expect(result.didCompact).toBe(true);
    expect(result.thread.sessionId).toBeNull();
    const lastAgent = [...result.thread.messages].reverse().find((m) => m.role === 'agent');
    expect(lastAgent?.usage?.lastRequestTokens).toBe(
      estimateOccupancyTokens(result.thread.messages),
    );
    expect(lastAgent?.usage?.lastRequestTokens).toBeLessThan(800_000);
  });

  it('archives user and agent prose without tool dumps or prior summaries', () => {
    const ts = '2026-04-01T00:00:00.000Z';
    const older = [
      msg('summary', 'already compacted', { ts }),
      msg('user', 'fix the login bug', { ts }),
      msg('user', 'keep-alive', { ts, origin: 'continue' }),
      msg('agent', '', {
        ts,
        parts: [
          {
            type: 'tool',
            id: 't1',
            name: 'Read',
            status: 'done',
            result: 'SECRET-TOOL-BODY',
          },
          { type: 'text', text: 'Patched auth.ts' },
        ],
      }),
    ];
    const archived = messagesForCompactArchive(older);
    expect(archived.map((m) => m.text)).toEqual(['fix the login bug', 'Patched auth.ts']);
    expect(JSON.stringify(archived)).not.toContain('SECRET-TOOL-BODY');
    expect(compactArchiveProse(older[0]!)).toBeNull();
    expect(appendCompactedMessages([{ role: 'user', text: 'first', ts }], older).map((m) => m.text)).toEqual([
      'first',
      'fix the login bug',
      'Patched auth.ts',
    ]);
  });

  it('keeps calls that presented a side column pane, so the Artifacts menu can reopen them', () => {
    const ts = '2026-12-01T00:00:00.000Z';
    const present = {
      type: 'tool' as const,
      id: 'toolu_report',
      name: 'mcp__sideboard__present_artifact',
      status: 'done' as const,
      input: { artifact_id: 'report', title: 'Report', type: 'markdown', content: '# Report' },
    };
    const read = { type: 'tool' as const, id: 't1', name: 'Read', status: 'done' as const, result: 'SECRET-TOOL-BODY' };
    const [archived] = messagesForCompactArchive([msg('agent', 'Here it is.', { ts, parts: [read, present] })]);
    expect(archived?.parts).toEqual([present]);
    expect(JSON.stringify(archived)).not.toContain('SECRET-TOOL-BODY');
    // A turn whose only output was the pane still archives it.
    expect(compactArchiveProse(msg('agent', '', { ts, parts: [present] }))?.parts).toEqual([present]);
  });

  it('maybeCompactContext keeps compacted turns for search, not the session seed', async () => {
    const messages = fatThread(20, 6_000);
    const marker = 'UNIQUE-SEARCH-PHRASE';
    messages[0] = msg('user', marker);
    const thread = {
      id: 't1',
      title: 'test',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'feat',
      worktreePath: '/tmp',
      repoPath: '/tmp',
      agent: 'claude',
      model: null,
      effort: 'high',
      fast: false,
      planMode: false,
      sessionId: 'sess-123',
      autonomy: 'default',
      sourceIsFork: false,
      status: 'idle',
      queue: [],
      parentThreadId: null,
      devPort: null,
      prUrl: null,
      prTitle: null,
      prState: null,
      stackId: null,
      stackLayer: null,
      userSetTitle: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages,
      attachments: [],
    } satisfies Thread;

    const thresholds = {
      maxChars: 50_000,
      minMessages: 10,
      keepRecentMessages: 6,
      keepRecentChars: 12_000,
    };
    const { older } = splitForCompaction(messages, thresholds);
    const result = await maybeCompactContext(
      thread,
      thresholds,
      async () => ({ summary: '- Compacted goals', method: 'extractive' }),
    );

    expect(result.didCompact).toBe(true);
    expect(result.thread.compactedMessages?.some((m) => m.text === marker)).toBe(true);
    expect(result.thread.compactedMessages?.some((m) => m.parts)).toBe(false);
    expect(result.thread.messages.some((m) => m.text === marker)).toBe(false);
    expect(result.thread.compactedMessages?.length).toBe(older.length);
    const seed = buildSessionSeed(result.thread.messages)!;
    expect(seed).not.toContain(marker);
    expect(estimateThreadChars(result.thread.messages)).toBeLessThan(estimateThreadChars(messages));

    const grown = {
      ...result.thread,
      messages: [
        ...result.thread.messages,
        ...fatThread(16, 6_000),
      ],
    };
    const second = await maybeCompactContext(
      grown,
      thresholds,
      async () => ({ summary: '- Compacted again', method: 'extractive' }),
    );
    expect(second.didCompact).toBe(true);
    expect(second.thread.compactedMessages?.some((m) => m.text === marker)).toBe(true);
    expect(second.thread.compactedMessages!.length).toBeGreaterThan(
      result.thread.compactedMessages!.length,
    );
    expect(second.thread.compactedMessages?.some((m) => m.role === 'summary')).toBe(false);
  });

  it('occupancy helpers read lastRequestTokens from the latest usage', () => {
    expect(lastRequestOccupancy({ messages: [] })).toBe(0);
    const messages = fatThread(4, 10);
    messages[3] = {
      ...messages[3]!,
      role: 'agent',
      usage: { inputTokens: 10, outputTokens: 2, lastRequestTokens: 12_000 },
    };
    expect(lastRequestOccupancy({ messages })).toBe(12_000);
    expect(shouldResetSessionForOccupancy({ messages }, 10_000)).toBe(true);
    expect(shouldResetSessionForOccupancy({ messages }, 20_000)).toBe(false);
  });

  it('cursor occupancy uses the transcript, not the billed turn sum', () => {
    const messages = fatThread(4, 40);
    messages[3] = {
      ...messages[3]!,
      role: 'agent',
      usage: {
        inputTokens: 505_503,
        outputTokens: 5_004,
        cacheReadTokens: 469_120,
        lastRequestTokens: 974_623,
      },
    };
    const estimated = estimateOccupancyTokens(messages);
    expect(estimated).toBeLessThan(100_000);
    expect(lastRequestOccupancy({ messages, agent: 'cursor' })).toBe(estimated);
    expect(
      forwardOccupancyTokens(messages, messages[3]!.usage, 1_000_000, {
        trustProviderOccupancy: false,
      }),
    ).toBe(estimated);
    expect(shouldResetSessionForOccupancy({ messages, agent: 'cursor' }, 750_000)).toBe(false);
  });

  it('codex session totals are not the context window', () => {
    const messages = fatThread(4, 40);
    messages[3] = {
      ...messages[3]!,
      role: 'agent',
      usage: { inputTokens: 900_000, outputTokens: 4_000, cacheReadTokens: 50_000 },
    };
    const estimated = estimateOccupancyTokens(messages);
    expect(lastRequestOccupancy({ messages, agent: 'codex' })).toBe(estimated);
    expect(forwardOccupancyTokens(messages, messages[3]!.usage, 1_000_000)).toBe(estimated);
    expect(shouldResetSessionForOccupancy({ messages, agent: 'codex' }, 750_000)).toBe(false);

    messages[3] = {
      ...messages[3]!,
      usage: {
        inputTokens: 20_000,
        outputTokens: 100,
        cacheReadTokens: 60_000,
        lastRequestTokens: 80_000,
      },
    };
    expect(lastRequestOccupancy({ messages, agent: 'codex' })).toBe(80_000);
    expect(forwardOccupancyTokens(messages, messages[3]!.usage, 1_000_000)).toBe(80_000);
  });

  it('a newer Codex session sum does not reuse an older last-request peak', () => {
    const messages = fatThread(4, 40);
    messages[1] = {
      ...messages[1]!,
      role: 'agent',
      usage: { inputTokens: 10, outputTokens: 2, lastRequestTokens: 900_000 },
    };
    messages[3] = {
      ...messages[3]!,
      role: 'agent',
      usage: { inputTokens: 1_200_000, outputTokens: 4_000 },
    };
    const estimated = estimateOccupancyTokens(messages);
    expect(estimated).toBeLessThan(750_000);
    expect(lastRequestOccupancy({ messages, agent: 'codex' })).toBe(estimated);
    expect(shouldResetSessionForOccupancy({ messages, agent: 'codex' }, 750_000)).toBe(false);
  });

  it('forwardContextUsage caps the meter to remaining transcript after compression', () => {
    const recent = fatThread(4, 200);
    const messages = [
      msg('summary', '- Prior work summarized'),
      ...recent.slice(0, 3),
      {
        ...recent[3]!,
        role: 'agent' as const,
        usage: { inputTokens: 50_000, outputTokens: 20, lastRequestTokens: 820_000 },
      },
    ];
    const forward = forwardContextUsage(messages[messages.length - 1]!.usage!, messages);
    expect(forward?.lastRequestTokens).toBe(estimateOccupancyTokens(messages));
    expect(forward!.lastRequestTokens!).toBeLessThan(820_000);
  });

  it('forwardOccupancyTokens uses remaining transcript after compression, not billed peak', () => {
    const recent = fatThread(4, 200);
    const messages = [
      msg('summary', '- Prior work summarized'),
      ...recent.slice(0, 3),
      {
        ...recent[3]!,
        role: 'agent' as const,
        usage: { inputTokens: 50_000, outputTokens: 20, lastRequestTokens: 820_000 },
      },
    ];
    const forward = forwardOccupancyTokens(messages, messages[messages.length - 1]!.usage);
    expect(forward).toBe(estimateOccupancyTokens(messages));
    expect(forward).toBeLessThan(820_000);
  });

  it('forwardOccupancyTokens ignores last-request billed leaks over the window', () => {
    const messages = [msg('user', 'hello'), msg('agent', 'ok')];
    const leak = {
      inputTokens: 800_000,
      outputTokens: 50_000,
      cacheReadTokens: 1_600_000,
      lastRequestTokens: 2_500_000,
    };
    const forward = forwardOccupancyTokens(messages, leak, 1_000_000);
    expect(forward).toBe(estimateOccupancyTokens(messages));
    expect(forward).toBeLessThan(10_000);
  });

  it('applyForwardOccupancy writes going-forward occupancy onto the last agent turn', () => {
    const messages = [
      msg('summary', '- Compacted'),
      msg('user', 'continue'),
      msg('agent', 'ok', {
        usage: { inputTokens: 10, outputTokens: 2, lastRequestTokens: 900_000 },
      }),
    ];
    const next = applyForwardOccupancy(messages);
    expect(next[2]?.usage?.lastRequestTokens).toBe(estimateOccupancyTokens(next));
    expect(next[2]?.usage?.lastRequestTokens).toBeLessThan(900_000);
  });
});
