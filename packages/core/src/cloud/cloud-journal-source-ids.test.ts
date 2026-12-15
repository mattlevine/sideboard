import { afterEach, describe, expect, it } from 'vitest';
import { resumeSession, workspaceOp } from './client/client-flows.js';
import { raiseCard } from './host/host-journal-ops.js';
import { journalHash, journalIdValid, type JournalEntry } from './op-envelope.js';
import { consentCard } from './testing/cards.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * Journal entry ids (docs/system/self-hosted-cloud.md §19.1 R1, §18.2): the
 * host's own `host:<gen>:<seq>`, and a workspace event's source id
 * `<workspaceId>:<wgen>:<seq>`. Before this, a client accepted only the first
 * and abandoned its session at the first workspace turn, which ended the
 * desktop's and the phone's feeds, approval cards included.
 */
describe('journal source ids on clients', () => {
  let stack: CloudStack | undefined;
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
    await stack?.close();
    stack = undefined;
  });

  it('a real workspace turn, then catch-up: the session stays, and the feed keeps delivering cards on the Mac and the phone', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const ws = await startWorkspaces(stack);
    close = () => ws.close();
    expect((await mac.catchUp()).path).toBeDefined();
    expect((await phone.catchUp()).path).toBeDefined();
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    expect((await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'work' })).view).toBe('applied');
    await until(() => a.host.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    // The turn's events are in the journal under their source ids.
    expect(Object.values(stack.host.journal.sourceHeads(a.workspaceId)).some((seq) => seq > 0)).toBe(true);
    for (const client of [mac, phone]) {
      const before = client.state.cursor!.seq;
      const result = await client.catchUp();
      expect(result).toMatchObject({ path: 'pages' });
      expect(client.state.cursor!.seq).toBeGreaterThan(before);
      expect(client.isOpen()).toBe(true);
    }
    // The feed keeps working: an approval card raised after the turn reaches both.
    raiseCard(stack.host, consentCard('after-the-turn'));
    for (const client of [mac, phone]) {
      await client.catchUp();
      expect(client.state.cards.some((c) => c.askId === 'after-the-turn')).toBe(true);
    }
    // And a reconnect resumes from the cursor rather than a snapshot.
    mac.close();
    await workspaceOp(phone, a.workspaceId, 'send', { chatId: 'c', text: 'more' });
    await resumeSession(mac);
    expect((await mac.catchUp()).path).toBe('pages');
    mac.close();
    phone.close();
  });
});

describe('journalIdValid (§19.1 R1)', () => {
  const ws = 'ws_abcdefgh12';
  const entry = (id: string, body: Record<string, unknown> = {}, gen = 'G'.repeat(22), seq = 7): JournalEntry => {
    const draft = { gen, seq, id, kind: 'turn', at: 1, body, prevHash: 'p' };
    return { ...draft, hash: journalHash(draft) };
  };

  it('accepts the host’s own id for this entry and a workspace source id tagged with its workspace', () => {
    expect(journalIdValid(entry(`host:${'G'.repeat(22)}:7`))).toBe(true);
    expect(journalIdValid(entry(`${ws}:wgen_-1:3`, { workspace: ws }))).toBe(true);
  });

  it.each([
    ['another generation', `host:${'H'.repeat(22)}:7`, {}],
    ['another seq', `host:${'G'.repeat(22)}:8`, {}],
    ['an untagged workspace event', `${ws}:wgen:3`, {}],
    ['a source id for another workspace than the tag', `${ws}:wgen:3`, { workspace: 'ws_otherother1' }],
    ['a malformed workspace id', 'ws_x:wgen:3', { workspace: 'ws_x' }],
    ['not a workspace id at all', 'evil:wgen:3', { workspace: 'evil' }],
    ['seq 0', `${ws}:wgen:0`, { workspace: ws }],
    ['a leading zero', `${ws}:wgen:03`, { workspace: ws }],
    ['an unsafe seq', `${ws}:wgen:99999999999999999999`, { workspace: ws }],
    ['a wgen too long', `${ws}:${'w'.repeat(33)}:3`, { workspace: ws }],
    ['a wgen with a colon', `${ws}:w:g:3`, { workspace: ws }],
    ['an extra part', `${ws}:wgen:3:4`, { workspace: ws }],
    ['empty', '', {}],
  ])('refuses %s', (_label, id, body) => {
    expect(journalIdValid(entry(id, body))).toBe(false);
  });
});
