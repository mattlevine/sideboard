import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { Orchestrator } from './orchestrator.js';
import { createQuotaFailoverChat } from './quota-failover.js';
import {
  PEER_NOTE_MAX_CHARS,
  PEER_NOTES_KEPT,
  formatPeerNotesForTurn,
  markPeerNotesDelivered,
  peekPeerNotesForTurn,
  pendingPeerNotes,
  sendPeerNote,
  takePeerNotesForTurn,
} from './peer-notes.js';
import { coordinatorTurnReminderFor } from './coordinator-prompt.js';

describe('peer notes', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-peer-notes-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function orchestration(title: string, extra: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = {
      ...createEmptyThread({
        title,
        sourceType: 'orchestration',
        sourceRef: `Own ${title}`,
        branchName: 'global',
        worktreePath: join(dataDir, 'global'),
        repoPath: GLOBAL_WORKSPACE_ID,
        agent: 'claude',
        parentThreadId: null,
      }),
      ...extra,
    };
    writeThread(t);
    return t;
  }

  function workspace(parentId: string): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const t = createEmptyThread({
      title: 'Fix panel',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/fix',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: parentId,
    });
    writeThread(t);
    return t;
  }

  it('stores the note on the recipient and does not start, queue or steer a turn', async () => {
    const sync = orchestration('Phone sync');
    const release = orchestration('Release');
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    const result = await sendPeerNote({ fromId: sync.id, to: release.id, message: 'I am changing relay.ts; hold the release cut.' });
    expect(result).toMatchObject({ ok: true, deduped: false, pending: 1, to: { id: release.id, title: 'Release orchestrator' } });
    const stored = readThread(release.id)!;
    expect(stored.peerNotes).toHaveLength(1);
    expect(stored.peerNotes![0]).toMatchObject({ fromId: sync.id, fromTitle: 'Phone sync', text: 'I am changing relay.ts; hold the release cut.' });
    expect(stored.peerNotes![0]!.deliveredAt).toBeUndefined();
    // No turn: status, queue and messages untouched; nothing called send.
    expect(stored.status).toBe('idle');
    expect(stored.queue).toEqual([]);
    expect(stored.messages).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('delivers pending notes in the next turn reminder, tagged with sender and link, once', async () => {
    const sync = orchestration('Phone sync');
    const release = orchestration('Release');
    await sendPeerNote({ fromId: sync.id, to: release.id, message: 'Heads-up one' });
    await sendPeerNote({ fromId: sync.id, to: release.id, message: 'Heads-up two' });
    const block = await takePeerNotesForTurn(readThread(release.id)!, { now: () => '2026-12-04T10:00:00.000Z' });
    const reminder = coordinatorTurnReminderFor(readThread(release.id)!, readThread, block);
    expect(reminder).toContain('Peer notes from other orchestrators (2)');
    expect(reminder).toContain('information only');
    expect(reminder).toContain(`[Phone sync orchestrator](sideboard://chat/${sync.id})`);
    expect(reminder).toContain('Heads-up one');
    expect(reminder).toContain('Heads-up two');
    const after = readThread(release.id)!;
    expect(after.peerNotes!.every((n) => n.deliveredAt === '2026-12-04T10:00:00.000Z')).toBe(true);
    // The next turn carries nothing.
    expect(await takePeerNotesForTurn(after)).toBeNull();
    expect(coordinatorTurnReminderFor(after, readThread, null)).not.toContain('Peer notes');
  });

  it('keeps notes pending until the turn that carried them has started', async () => {
    const a = orchestration('A');
    const b = orchestration('B');
    await sendPeerNote({ fromId: a.id, to: b.id, message: 'Hold the cut' });
    const peek = peekPeerNotesForTurn(readThread(b.id)!)!;
    expect(peek.block).toContain('Hold the cut');
    // The agent never spawned: the next turn still carries the note.
    expect(peekPeerNotesForTurn(readThread(b.id)!)!.block).toContain('Hold the cut');
    await markPeerNotesDelivered(peek.delivery, { now: () => '2026-12-04T11:00:00.000Z' });
    expect(readThread(b.id)!.peerNotes![0]!.deliveredAt).toBe('2026-12-04T11:00:00.000Z');
    expect(peekPeerNotesForTurn(readThread(b.id)!)).toBeNull();
    // Marking again is a no-op.
    await markPeerNotesDelivered(peek.delivery, { now: () => '2026-12-04T12:00:00.000Z' });
    expect(readThread(b.id)!.peerNotes![0]!.deliveredAt).toBe('2026-12-04T11:00:00.000Z');
  });

  it('dedupes an identical pending note from the same sender', async () => {
    const a = orchestration('A');
    const b = orchestration('B');
    const first = await sendPeerNote({ fromId: a.id, to: b.id, message: 'Same' });
    const again = await sendPeerNote({ fromId: a.id, to: b.id, message: '  Same  ' });
    expect(again).toMatchObject({ ok: true, deduped: true, pending: 1 });
    expect(first.ok && again.ok && again.noteId === first.noteId).toBe(true);
    expect(readThread(b.id)!.peerNotes).toHaveLength(1);
    // A third orchestrator sending the same words is a different note.
    const c = orchestration('C');
    expect(await sendPeerNote({ fromId: c.id, to: b.id, message: 'Same' })).toMatchObject({ deduped: false, pending: 2 });
    // Once delivered, the same words again are a new note.
    await takePeerNotesForTurn(readThread(b.id)!);
    expect(await sendPeerNote({ fromId: a.id, to: b.id, message: 'Same' })).toMatchObject({ deduped: false, pending: 1 });
  });

  it('refuses self, a quota continuation of self, archived chats, workspaces, non-orchestrator callers, empty and long notes', async () => {
    const a = orchestration('A');
    const b = orchestration('B');
    const gone = orchestration('Gone', { status: 'archived' });
    const wt = workspace(a.id);
    const refuse = async (input: Parameters<typeof sendPeerNote>[0]) => {
      const r = await sendPeerNote(input);
      expect(r.ok).toBe(false);
      return r.ok ? '' : r.error;
    };
    expect(await refuse({ fromId: a.id, to: a.id, message: 'hi' })).toMatch(/this orchestrator/);
    const a2 = createQuotaFailoverChat(readThread(a.id)!, 'codex', 'usage limit');
    expect(await refuse({ fromId: a2.id, to: a.id, message: 'hi' })).toMatch(/this orchestrator/);
    expect(await refuse({ fromId: a.id, to: a2.id, message: 'hi' })).toMatch(/this orchestrator/);
    expect(await refuse({ fromId: a.id, to: gone.id, message: 'hi' })).toMatch(/archived/);
    expect(await refuse({ fromId: a.id, to: wt.id, message: 'hi' })).toMatch(/not an orchestrator/);
    expect(await refuse({ fromId: wt.id, to: b.id, message: 'hi' })).toMatch(/calling chat is not an orchestrator/);
    expect(await refuse({ fromId: undefined, to: b.id, message: 'hi' })).toMatch(/calling chat/);
    expect(await refuse({ fromId: a.id, to: 'nope', message: 'hi' })).toMatch(/No chat matches/);
    expect(await refuse({ fromId: a.id, to: b.id, message: '   ' })).toMatch(/needs a message/);
    expect(await refuse({ fromId: a.id, to: b.id, message: 'x'.repeat(PEER_NOTE_MAX_CHARS + 1) })).toMatch(/cap is/);
    expect(readThread(b.id)!.peerNotes ?? []).toEqual([]);
  });

  it('names the live orchestrator an archived one reported to', async () => {
    const a = orchestration('A');
    const parent = orchestration('Parent');
    const sub = orchestration('Sub', { status: 'archived', parentThreadId: parent.id, subOrchestrator: true });
    const r = await sendPeerNote({ fromId: a.id, to: sub.id, message: 'hi' });
    expect(r.ok ? '' : r.error).toContain(`Leave the note for Parent orchestrator (id ${parent.id}`);
    const self = await sendPeerNote({ fromId: parent.id, to: sub.id, message: 'hi' });
    expect(self.ok ? '' : self.error).toContain('Tell the person');
  });

  it('follows an archived recipient to its live quota continuation, and delivers notes left on the earlier chat', async () => {
    const a = orchestration('A');
    const b = orchestration('B');
    // A note lands on b just before it hits its limit.
    await sendPeerNote({ fromId: a.id, to: b.id, message: 'Before failover' });
    const b2 = createQuotaFailoverChat(readThread(b.id)!, 'codex', 'usage limit');
    updateThread(b.id, { status: 'archived' });
    expect(await sendPeerNote({ fromId: a.id, to: b.id, message: 'After failover' })).toMatchObject({ ok: true, to: { id: b2.id } });
    expect(pendingPeerNotes(readThread(b2.id)!).map((n) => n.text)).toEqual(['Before failover', 'After failover']);
    const block = await takePeerNotesForTurn(readThread(b2.id)!)!;
    expect(block).toContain('Before failover');
    expect(pendingPeerNotes(readThread(b2.id)!)).toEqual([]);
    // The earlier chat handed its notes to the continuation.
    expect(readThread(b.id)!.peerNotes).toEqual([]);
    expect(readThread(b2.id)!.peerNotes!.every((n) => n.deliveredAt)).toBe(true);
  });

  it('keeps every pending note and only the newest delivered ones', async () => {
    const a = orchestration('A');
    const b = orchestration('B');
    for (let i = 0; i < PEER_NOTES_KEPT + 5; i++) {
      await sendPeerNote({ fromId: a.id, to: b.id, message: `n${i}` });
      await takePeerNotesForTurn(readThread(b.id)!);
    }
    await sendPeerNote({ fromId: a.id, to: b.id, message: 'pending' });
    const notes = readThread(b.id)!.peerNotes!;
    expect(notes.filter((n) => n.deliveredAt)).toHaveLength(PEER_NOTES_KEPT);
    expect(notes.at(-1)).toMatchObject({ text: 'pending' });
    expect(notes[0]!.text).toBe('n5');
  });

  it('formats multi-line notes on one line', async () => {
    const block = formatPeerNotesForTurn([
      { id: '1', fromId: 'x', fromTitle: 'Docs', text: 'line one\n  line two', ts: '2026-12-04T00:00:00.000Z' },
    ])!;
    expect(block).toContain('[Docs orchestrator](sideboard://chat/x) at 2026-12-04T00:00:00.000Z: line one line two');
    expect(formatPeerNotesForTurn([])).toBeNull();
  });
});
