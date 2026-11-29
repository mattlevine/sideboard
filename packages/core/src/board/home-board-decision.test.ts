import { describe, expect, it } from 'vitest';
import { phoneArtifactAckText, phoneSchemaSubmitText } from '../remote/phone-outbound.js';
import type { Thread } from '../types/thread.js';
import { listNeedsYouChats, needsYouDecisionText, needsYouPlanApproveText } from './home-board.js';

function thread(partial: Partial<Thread> & Pick<Thread, 'id'>): Thread {
  return {
    title: partial.title ?? 't',
    sourceType: partial.sourceType ?? 'branch',
    sourceRef: partial.sourceRef ?? 'main',
    branchName: partial.branchName ?? 'feature',
    worktreePath: partial.worktreePath ?? `/wt/${partial.id}`,
    repoPath: partial.repoPath ?? '/repo',
    agent: partial.agent ?? 'claude',
    model: partial.model ?? null,
    effort: partial.effort ?? 'high',
    fast: partial.fast ?? false,
    planMode: partial.planMode ?? false,
    sessionId: partial.sessionId ?? null,
    autonomy: partial.autonomy ?? 'default',
    sourceIsFork: partial.sourceIsFork ?? false,
    status: partial.status ?? 'idle',
    queue: partial.queue ?? [],
    parentThreadId: partial.parentThreadId ?? null,
    devPort: partial.devPort ?? null,
    prUrl: partial.prUrl ?? null,
    prTitle: partial.prTitle ?? null,
    prState: partial.prState ?? null,
    stackId: partial.stackId ?? null,
    stackLayer: partial.stackLayer ?? null,
    userSetTitle: partial.userSetTitle ?? false,
    createdAt: partial.createdAt ?? '2026-08-01T00:00:00.000Z',
    updatedAt: partial.updatedAt ?? '2026-08-01T00:00:00.000Z',
    messages: partial.messages ?? [],
    attachments: partial.attachments ?? [],
    lastError: partial.lastError,
    ...partial,
  };
}

describe('listNeedsYouChats decisions', () => {
  it('attaches the plan approve text and a decision the list can answer', () => {
    const artifact = { kind: 'artifact' as const, id: 'a', title: 'Notes', summary: 'Ship notes' };
    const schema = {
      kind: 'schema' as const,
      id: 's',
      title: 'Publish post',
      fields: [{ name: 'title', label: 'Title', required: true, value: 'Hello' }],
      omitted: ['Slug'],
    };
    const rows = listNeedsYouChats([
      thread({
        id: 'plan',
        agentBlock: {
          source: 'plan',
          reason: 'Plan is ready',
          at: '2026-11-03T00:00:00.000Z',
        },
      }),
      thread({
        id: 'doc',
        agentBlock: {
          source: 'decision',
          reason: 'Acknowledge "Notes"',
          at: '2026-11-02T00:00:00.000Z',
          decision: artifact,
        },
      }),
      thread({
        id: 'form',
        agentBlock: {
          source: 'decision',
          reason: 'Complete "Publish post"',
          at: '2026-11-01T00:00:00.000Z',
          decision: schema,
        },
      }),
      thread({
        id: 'bare',
        agentBlock: {
          source: 'decision',
          reason: 'Waiting on a decision',
          at: '2026-10-31T00:00:00.000Z',
        },
      }),
    ]);
    expect(rows.map((row) => row.thread.id)).toEqual(['plan', 'doc', 'form', 'bare']);
    expect(rows[0]?.answer).toEqual({ kind: 'plan', text: needsYouPlanApproveText() });
    expect(rows[1]?.answer).toEqual({ kind: 'decision', decision: artifact });
    expect(rows[2]?.answer).toEqual({ kind: 'decision', decision: schema });
    expect(rows[3]?.answer).toBeNull();
    expect(needsYouDecisionText(artifact)).toBe(phoneArtifactAckText('Notes'));
    const filled = [{ label: 'Title', value: 'Hello' }];
    expect(needsYouDecisionText(schema, filled)).toBe(
      phoneSchemaSubmitText('Publish post', filled, ['Slug']),
    );
    expect(needsYouDecisionText(schema)).toBe(phoneSchemaSubmitText('Publish post', [], ['Slug']));
  });
});
