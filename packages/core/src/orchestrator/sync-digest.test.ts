import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { readOrchestratorSync, recordPersonSyncEvent } from '../store/orchestrator-sync.js';
import { recordPersonGitButton } from '../store/person-send.js';
import type { Thread } from '../types/thread.js';
import { buildSyncDigest, interruptedWaitRef, MAX_DIGEST_LINES, peekOrchestratorTurnInbox, peekSyncDigest } from './sync-digest.js';

const SINCE = '2026-12-13T10:00:00.000Z';

function orch(title: string, patch: Partial<Thread> = {}): Thread {
  const t = {
    ...createEmptyThread({
      title,
      sourceType: 'orchestration',
      sourceRef: title,
      branchName: 'global',
      worktreePath: '/tmp/global',
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    }),
    status: 'idle' as const,
    ...patch,
  };
  writeThread(t);
  return readThread(t.id)!;
}

function chat(title: string, parent: Thread | null, patch: Partial<Thread> = {}): Thread {
  const t: Thread = {
    ...createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: `thread/${title}`,
      worktreePath: `/tmp/wt-${title}`,
      repoPath: '/tmp/repo',
      agent: 'claude',
      parentThreadId: parent?.id ?? null,
    }),
    status: 'idle',
    ...patch,
  };
  writeThread(t);
  return readThread(t.id)!;
}

const reply = (text: string, ts: string) => [
  { role: 'user' as const, text: 'go', ts: SINCE },
  { role: 'agent' as const, text, ts },
];

describe('since-your-last-turn digest', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-sync-digest-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('lists finished turns, merged PRs, archives, the person\'s messages, and pending asks with full chat links', () => {
    const lead = orch('Lead', { messages: [{ role: 'agent', text: 'Started both.', ts: SINCE }] });
    const ui = chat('UI fix', lead, {
      messages: reply('I will look at the chip first.\n\nFixed the roster chip; PR #580 is green.', '2026-12-13T10:20:00.000Z'),
      prUrl: 'https://github.com/o/r/pull/580',
      prState: 'MERGED',
      updatedAt: '2026-12-13T10:21:00.000Z',
    });
    const broke = chat('Migrate', lead, {
      status: 'error',
      lastError: 'Session limit reached',
      messages: reply('', '2026-12-13T10:30:00.000Z'),
    });
    const old = chat('Old', lead, { messages: reply('earlier', '2026-12-13T09:00:00.000Z') });
    const asking = chat('Docs', lead, {
      agentBlock: { reason: 'Delete the stale comment on #570?', source: 'ask_user', at: SINCE } as Thread['agentBlock'],
    });
    const gone = chat('Gone', lead, { status: 'archived', archivedAt: '2026-12-13T10:40:00.000Z' });
    chat('Elsewhere', null, { messages: reply('not mine', '2026-12-13T10:50:00.000Z') });
    expect(recordPersonSyncEvent(ui, 'merge', { now: () => '2026-12-13T10:22:00.000Z' })).toBe(true);

    const peek = peekSyncDigest(readThread(lead.id)!, { now: '2026-12-13T11:00:00.000Z' });
    const block = peek.block!;
    expect(block.split('\n')[0]).toMatch(/^Since your last turn/);
    expect(block).toContain(`- The person wrote in [UI fix](sideboard://chat/${ui.id}): "merge"`);
    expect(block).toContain(`- [UI fix](sideboard://chat/${ui.id}) — turn completed: "Fixed the roster chip; PR #580 is green."; PR #580 merged`);
    expect(block).toContain(`- [Migrate](sideboard://chat/${broke.id}) — turn failed: "Session limit reached"`);
    expect(block).toContain(`- [Gone](sideboard://chat/${gone.id}) — archived`);
    expect(block).toContain(`- [Docs](sideboard://chat/${asking.id}) waits on the person: Delete the stale comment on #570?`);
    expect(block).not.toContain(old.id);
    expect(block).not.toContain('Elsewhere');

    // Delivered once: the next turn starts from the saved snapshot.
    peek.commit();
    expect(readOrchestratorSync(lead.id).person).toEqual([]);
    const again = peekSyncDigest(readThread(lead.id)!, { now: '2026-12-13T11:05:00.000Z' }).block!;
    expect(again).not.toContain('turn completed');
    expect(again).not.toContain('merge"');
    expect(again).toContain('waits on the person'); // still pending
  });

  it('keeps person events recorded between peek and delivery', () => {
    const lead = orch('Lead', { messages: [{ role: 'agent', text: 'ok', ts: SINCE }] });
    const w = chat('Worker', lead);
    recordPersonSyncEvent(w, 'first');
    const peek = peekSyncDigest(readThread(lead.id)!);
    recordPersonSyncEvent(w, 'second');
    peek.commit();
    expect(readOrchestratorSync(lead.id).person.map((e) => e.text)).toEqual(['second']);
  });

  it('records git buttons and answers, and skips orchestrator chats and unowned ones', () => {
    const lead = orch('Lead');
    const w = chat('Worker', lead, {
      agentBlock: { reason: 'Which port?', source: 'ask_user', at: SINCE } as Thread['agentBlock'],
    });
    recordPersonGitButton(w, 'merge');
    recordPersonSyncEvent(w, '3000');
    expect(recordPersonSyncEvent(lead, 'hello lead')).toBe(false);
    expect(recordPersonSyncEvent(chat('Loose', null), 'hi')).toBe(false);
    const events = readOrchestratorSync(lead.id).person;
    expect(events.map((e) => [e.text, e.answered ?? false])).toEqual([
      ['(pressed the merge button)', true],
      ['3000', true],
    ]);
  });

  it('sends a Review chat\'s events to the orchestrator that requested it', () => {
    const owner = orch('Owner');
    const lead = orch('Lead');
    const review = chat('Review', owner, {
      reviewRequestedBy: lead.id,
      messages: reply('Approve with nits.', '2026-12-13T10:10:00.000Z'),
    });
    recordPersonSyncEvent(review, 'thanks');
    expect(readOrchestratorSync(lead.id).person).toHaveLength(1);
    expect(readOrchestratorSync(owner.id).person).toHaveLength(0);
    const leadNow = { ...readThread(lead.id)!, messages: [{ role: 'agent' as const, text: 'asked', ts: SINCE }] };
    writeThread(leadNow);
    expect(peekSyncDigest(readThread(lead.id)!).block).toContain(`[Review](sideboard://chat/${review.id}) — turn completed`);
    expect(peekSyncDigest(readThread(owner.id)!).block ?? '').not.toContain(review.id);
  });

  it('tells the orchestrator when its previous turn was cut off mid-wait', () => {
    const w = chat('Worker', null);
    const parts = [
      { type: 'tool' as const, id: 'a', name: 'mcp__sideboard__wait_for_turn', input: { ref: w.id }, status: 'done' as const, result: '{"stillRunning":true}' },
      { type: 'tool' as const, id: 'b', name: 'mcp__sideboard__wait_for_turn', input: { ref: w.id }, status: 'error' as const, result: 'MCP error -32000: Connection closed' },
    ];
    expect(interruptedWaitRef(parts)).toBe(w.id);
    expect(interruptedWaitRef(parts.slice(0, 1))).toBeNull();
    const lead = orch('Lead', { messages: [{ role: 'agent', text: 'Waiting on Worker.', ts: SINCE, parts }] });
    const digest = buildSyncDigest({
      orchestrator: lead,
      owned: [],
      state: { since: SINCE, chats: {}, person: [] },
      find: readThread,
    });
    expect(digest.block).toContain(`cut off during wait_for_turn on [Worker](sideboard://chat/${w.id})`);
    expect(digest.block).toContain('Restart that wait');
  });

  it('caps the digest and says how many lines it left out', () => {
    const lead = orch('Lead', { messages: [{ role: 'agent', text: 'ok', ts: SINCE }] });
    for (let i = 0; i < MAX_DIGEST_LINES + 5; i++) recordPersonSyncEvent(chat(`W${i}`, lead), `note ${i}`);
    const block = peekSyncDigest(readThread(lead.id)!).block!;
    const lines = block.split('\n');
    expect(lines).toHaveLength(MAX_DIGEST_LINES + 1);
    expect(lines.at(-1)).toBe('- …and 6 more (list_chats / list_org).');
  });

  it('rides the turn reminder with peer notes, and marks both on delivery', () => {
    const lead = orch('Lead', { messages: [{ role: 'agent', text: 'ok', ts: SINCE }] });
    const w = chat('Worker', lead);
    recordPersonSyncEvent(w, 'ship it');
    let delivered = 0;
    const inbox = peekOrchestratorTurnInbox(readThread(lead.id)!, () => delivered++)!;
    expect(inbox.block).toContain('ship it');
    inbox.deliver();
    expect(delivered).toBe(1);
    expect(peekOrchestratorTurnInbox(readThread(lead.id)!)!.block).toBeNull();
    expect(peekOrchestratorTurnInbox(w)).toBeNull();
  });
});
