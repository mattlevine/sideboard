import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ANSWER_WAITING, PhoneAskFeed } from '../../../../apps/mobile/phone-cloud-asks.ts';
import { mergePhoneList } from '../../../../apps/mobile/phone-one-list.ts';
import { createPhoneCloud, type PhoneCloud } from '../../../../apps/mobile/phone-cloud-core.ts';
import { dispatchPhoneCloud, setPhoneCloudEnroller } from '../remote/phone-cloud.js';
import { addClient, answerWorkspaceAsk, resumeSession, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { ANSWERED_SHOWN_MS, cloudTurnAsks, openTurnAsks } from './client/turn-asks.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * C12 (docs/system/self-hosted-cloud.md §25.7): a cloud turn's questions in the
 * phone's Needs you, with the Mac off. The phone's own feed over a real relay,
 * cloud host and workspace host; the harness is a stand-in that asks through
 * the turn's MCP server. What needs a device: the cards on screen.
 */

const memory = () => {
  const map = new Map<string, string>();
  return { getItem: async (k: string) => map.get(k) ?? null, setItem: async (k: string, v: string) => void map.set(k, v), removeItem: async (k: string) => void map.delete(k) };
};

const QUESTION = { questions: [{ question: 'Which one?', options: [{ label: 'Apple' }, { label: 'Banana' }] }] };

describe('C12: questions in Needs you', { timeout: 120_000 }, () => {
  let stack: CloudStack | undefined;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    setPhoneCloudEnroller(null);
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    stack = undefined;
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close(), () => mac.close());
    const { spawner, started } = standInSpawner();
    const m = await ws.machine({ project: '/app', repo: 'owner/app', agent: 'claude', spawner });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    const app: PhoneCloud = createPhoneCloud({ storage: memory(), secure: memory(), randomBytes: (n) => new Uint8Array(randomBytes(n)), openSocket: (url) => openWs(url) });
    closers.push(() => app.close());
    await enrol(app, mac);
    // Added after this phone, so its copy of the device list names it.
    const second = await addPhone(stack, mac, 'Other phone');
    closers.push(() => second.close());
    const feed = new PhoneAskFeed(() => app.openSession(stack!.relayUrl, [stack!.phoneSession]), 100);
    closers.push(() => feed.stop());

    /** A turn that asks, started by the Mac just before it goes away. */
    const ask = async () => {
      expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'go' })).view).toBe('applied');
      await until(() => started.length === 1, 10_000, 'turn');
      const agent = started[0]!;
      const result = agent.tool('ask_user', QUESTION);
      mac.close();
      return { agent, result };
    };
    const shown = () => feed.turns().map((t) => ({ place: t.place, header: t.ask.header, options: t.ask.options, answered: t.answered }));
    return { mac, ws, second, app, m, feed, ask, shown };
  }

  async function enrol(app: PhoneCloud, mac: CloudClient) {
    setPhoneCloudEnroller(async (publicKey, label) => {
      await addClient(mac, publicKey, label);
      return { deviceId: stack!.deviceId, hostKey: mac.hostKey!, bootstrapKey: mac.state.bootstrapKey!, label };
    });
    await app.hydrate();
    app.requestEnroll();
    const command = (await app.pendingEnrollCommand())!;
    const reply = await new Promise<object>((resolve) => dispatchPhoneCloud(command.text, resolve));
    app.applyReply(JSON.parse(JSON.stringify(reply)) as Record<string, unknown>, true);
  }

  it('shows and counts a question with the Mac off, and the answer reaches the turn', async () => {
    const t = await setup();
    const { agent, result } = await t.ask();
    await t.feed.start();
    await until(() => openTurnAsks(t.feed.turns()).length === 1, 10_000, 'in Needs you');
    expect(t.shown()).toEqual([{ place: 'owner/app', header: 'Which one?', options: ['Apple', 'Banana'], answered: null }]);

    expect(await t.feed.answerTurn(t.feed.turns()[0]!, 'Apple')).toEqual({ ok: true, message: 'Sent.' });
    expect((await result).text).toContain('Which one? → Apple');
    // This phone's own answer leaves nothing behind.
    await until(() => t.feed.turns().length === 0, 10_000, 'gone');

    // A second device sees who answered.
    await t.second.catchUp();
    expect(cloudTurnAsks(t.second).map((a) => a.answered)).toEqual([expect.stringMatching(/^Answered on your phone at .+: Apple$/)]);
    expect(openTurnAsks(cloudTurnAsks(t.second))).toEqual([]);
    agent.finish();
  });

  it('shows the question and the chat of a copy returned, then taken over again, with the Mac off', async () => {
    const t = await setup();
    const listed = async () => {
      await t.app.refresh(stack!.relayUrl, [stack!.phoneSession]);
      const view = t.app.view();
      const list = mergePhoneList({ live: null, host: view.deviceId!, connected: view.connected, syncedAt: view.syncedAt, mirror: view.mirror, cloud: view.workspaces, places: view.places });
      return list.flatMap((p) => p.worktrees.flatMap((w) => w.chats.map((c) => [c.id, c.preview])));
    };
    // The work went back to the Mac, whose list told this phone the copy is no one's entry.
    t.ws.workspaces.journalRow(t.m.workspaceId, { chatId: 'c', queued: 0 });
    t.ws.workspaces.journalRow(t.m.workspaceId, { returned: true });
    await t.app.hydrate();
    t.app.sawRetired([`${t.m.workspaceId}/c`]);
    expect(await listed()).toEqual([]);

    // The Mac goes away and the cloud takes the same workspace and chat again.
    t.ws.workspaces.journalRow(t.m.workspaceId, { returned: false });
    const { agent } = await t.ask();
    await t.feed.start();
    await until(() => openTurnAsks(t.feed.turns()).length === 1, 10_000, 'in Needs you');
    await until(async () => (await listed()).some(([, preview]) => preview === 'Waiting on you'), 10_000, 'listed');
    expect(t.app.view().mirror.cloudRetired).toEqual([`${t.m.workspaceId}/c`]);
    expect(await listed()).toEqual([['c', 'Waiting on you']]);
    agent.finish();
  });

  it('keeps the card’s buttons off while an answer waits, and sends it again by itself', async () => {
    const t = await setup();
    const { agent } = await t.ask();
    await t.feed.start();
    await until(() => t.feed.turns().length === 1, 10_000, 'in Needs you');
    expect(t.feed.turns()[0]!.waiting).toBe(false);
    agent.finish();
    await t.m.stop();
    await until(() => stack!.host.router.connectedMachines().length === 0, 5000, 'stopped');

    expect(await t.feed.answerTurn(t.feed.turns()[0]!, 'Apple')).toEqual({ ok: false, message: ANSWER_WAITING });
    await until(() => t.feed.turns()[0]?.waiting === true, 10_000, 'waiting');

    t.m.start();
    await until(() => t.m.host.connected, 5000, 'back');
    const phone = (await t.app.openSession(stack!.relayUrl, [stack!.phoneSession]))!;
    for (const item of phone.state.ops) item.lastSentAt = 0; // due, as a minute later
    await until(() => phone.state.ops.length === 0 && !t.feed.turns().some((ask) => ask.waiting), 15_000, 'sent again');
  });

  it('says a question was answered on the Mac, without counting it, for a while', async () => {
    const t = await setup();
    const { agent, result } = await t.ask();
    await t.feed.start();
    await until(() => t.feed.turns().length === 1, 10_000, 'in Needs you');

    await resumeSession(t.mac);
    await t.mac.catchUp();
    const askId = t.feed.turns()[0]!.ask.askId;
    expect((await answerWorkspaceAsk(t.mac, t.m.workspaceId, 'c', askId, 'Banana')).view).toBe('applied');
    await result;

    await until(() => t.feed.turns()[0]?.answered !== null, 10_000, 'told');
    expect(t.feed.turns()[0]!.answered).toMatch(/^Answered on your Mac at .+: Banana$/);
    expect(openTurnAsks(t.feed.turns())).toEqual([]);
    // Tapping it anyway changes nothing.
    expect(await t.feed.answerTurn(t.feed.turns()[0]!, 'Apple')).toMatchObject({ ok: false });
    await t.second.catchUp();
    expect(cloudTurnAsks(t.second, Date.now() + ANSWERED_SHOWN_MS + 60_000)).toEqual([]);
    agent.finish();
  });
});
