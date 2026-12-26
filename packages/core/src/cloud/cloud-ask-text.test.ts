import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { phoneCloudAsks } from '../../../../apps/mobile/phone-cloud-chat.ts';
import { addClient, answerWorkspaceAsk, lockCloud, workspaceOp } from './client/client-flows.js';
import { MemoryClientStore } from './client/client-state.js';
import { CLIENT_CAPS, type CloudClient, type CloudClientOptions } from './client/cloud-client.js';
import { cloudTurnAsks } from './client/turn-asks.js';
import { hashName } from './host/host-mirror-store.js';
import { boardRows } from './mac-rows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { answeredText } from './workspace-rows.js';

/**
 * What a cloud turn asks its person (docs/system/self-hosted-cloud.md §26.1) is
 * never readable on the cloud host's disk: the journal holds ids, and the text
 * is encrypted and goes when the ask ends, with its chat or workspace, and at
 * Lock. Each test scans every file the host has.
 */

let stack: CloudStack | undefined;
let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;

afterEach(async () => {
  await ws?.close();
  await stack?.close();
  ws = undefined;
  stack = undefined;
});

/** A question (with its header and choices), a command and a plan: nothing else says these. */
const QUESTION = { questions: [{ question: 'Canary-question-4c1?', header: 'Canary-head', options: [{ label: 'Canary-choice-a', description: 'Canary-description' }, { label: 'Canary-choice-b' }] }] };
const COMMAND = { tool_name: 'Bash', input: { command: 'git push origin Canary-command-8d2' }, tool_use_id: 't1' };
const PLAN = '1. Canary-plan-2e7';
const WRITTEN = 'Canary-written-answer';

/** Every file under `dir` that holds any canary as written. */
function holding(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holding(path);
    return /canary-/i.test(readFileSync(path, 'latin1')) ? [path] : [];
  });
}

const sealed = (m: TestMachine, chatId = 'c') => join(stack!.dataDir, 'mirror', 'asks', hashName(m.workspaceId), hashName(chatId));
const journal = () => readFileSync(join(stack!.dataDir, 'journal.jsonl'), 'utf8');
const open = (m: TestMachine) => m.host.store.allAsks().filter((a) => a.state === 'open');

async function setup(opts: { askHoldMs?: number } = {}) {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  ws = await startWorkspaces(stack);
  const { spawner, started } = standInSpawner();
  const m = await ws.machine({ project: '/a', agent: 'claude', spawner, ...(opts.askHoldMs ? { askHoldMs: opts.askHoldMs } : {}) });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  const turn = async (chatId = 'c', planMode = false) => {
    const n = started.length + 1;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text: 'go', planMode })).view).toBe('applied');
    await until(() => started.length === n, 10_000, `turn ${n}`);
    return started[n - 1]!;
  };
  /** The question and the permission prompt of one chat, both open. */
  const askBoth = async (chatId = 'c') => {
    const agent = await turn(chatId);
    const before = open(m).length;
    const question = agent.tool('ask_user', QUESTION);
    await until(() => open(m).length === before + 1, 10_000, 'the question');
    const permission = agent.canUseTool(COMMAND);
    await until(() => open(m).length === before + 2, 10_000, 'the permission prompt');
    const [q, p] = open(m).slice(before);
    return { agent, question, permission, askIds: [q!.askId, p!.askId] as const };
  };
  await mac.catchUp();
  return { mac, m, turn, askBoth };
}

const asks = async (device: CloudClient, m: TestMachine) => (await device.catchUp(), device.state.rows![m.workspaceId]!.asks);

/** The host holds the text, sealed, and a device reads all of it. */
async function readable(device: CloudClient, m: TestMachine, askIds: readonly string[]) {
  const seen = await asks(device, m);
  expect(askIds.map((id) => seen[id]?.header)).toEqual(['Canary-question-4c1?', expect.any(String)]);
  expect(JSON.stringify(askIds.map((id) => seen[id]?.content))).toContain('Canary-command-8d2');
  expect(holding(stack!.dataDir)).toEqual([]);
}

/** An app as released before the text left the journal: it declares journal 1. */
async function oldApp(mac: CloudClient, onEvent?: CloudClientOptions['onEvent']) {
  const store = new MemoryClientStore({ pinnedHostKey: stack!.execKey(), bootstrapKey: mac.state.bootstrapKey });
  const old = stack!.client({ store, credentials: { sessionTokens: [stack!.phoneSession] }, caps: { ...CLIENT_CAPS, journal: 1 }, ...(onEvent ? { onEvent } : {}) });
  await addClient(mac, old.device.publicKey, 'Old phone');
  await old.connect();
  await old.openSession();
  await old.catchUp();
  return old;
}

/** The next row fetch fails, as a busy host's would. Returns the requests made from now on. */
function failRowFetch(device: CloudClient): string[] {
  const sent: string[] = [];
  const real = device.request.bind(device);
  let left = 1;
  device.request = (message, types, timeoutMs) => {
    sent.push(String(message.type));
    return message.type === 'workspace-row' && left-- > 0 ? Promise.reject(new Error('cloud host busy')) : real(message, types, timeoutMs);
  };
  return sent;
}

const resolved = () => until(() => journal().includes('"kind":"ask-resolved"'), 10_000, 'the answer journaled');

describe('an app from before an ask’s text left the journal', { timeout: 60_000 }, () => {
  it('takes the rows instead of a blank ask, and can answer it', async () => {
    const { mac, m, askBoth } = await setup();
    const old = await oldApp(mac);
    const { agent, permission, askIds } = await askBoth();
    const sent = failRowFetch(old); // it makes no such request
    expect(await old.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'asks-in-rows' });
    const rows = old.state.rows![m.workspaceId]!.asks;
    expect(rows[askIds[0]]).toMatchObject({ header: 'Canary-question-4c1?' });
    expect(JSON.stringify(rows[askIds[1]]!.content)).toContain('Canary-command-8d2');
    expect(sent).not.toContain('workspace-row');

    expect((await answerWorkspaceAsk(old, m.workspaceId, 'c', askIds[1], 'Allow')).view).toBe('applied');
    expect(await permission).toMatchObject({ behavior: 'allow' });
    await resolved();
    expect(await old.catchUp()).toMatchObject({ path: 'pages' }); // no ask pending: pages as before
    expect(holding(stack!.dataDir).length).toBe(0);
    agent.finish();
  });

  it('takes the rows when the ask arrives between two pages', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    let ask = false;
    const old = await oldApp(mac, (event) => {
      if (event.kind !== 'journal' || !ask) return;
      ask = false;
      stack!.host.journal.append('ask', { workspace: 'ws_a', chatId: 'c', askId: 'q_late' });
    });
    for (let i = 0; i < 600; i++) stack.host.journal.append('row', { workspace: 'ws_a', title: `t${i}` });
    ask = true;
    expect(await old.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'asks-in-rows' });
    expect(ask).toBe(false);
  });
});

describe('an ask’s text a device has not fetched', { timeout: 60_000 }, () => {
  it('is not shown as a blank card, and arrives with the next catch-up', async () => {
    const { mac, m, askBoth } = await setup();
    const phone = await addPhone(stack!, mac);
    await phone.catchUp();
    const { askIds } = await askBoth();
    failRowFetch(phone);
    await phone.catchUp();
    expect(Object.keys(phone.state.rows![m.workspaceId]!.asks).sort()).toEqual([...askIds].sort());
    expect(cloudTurnAsks(phone)).toEqual([]);
    expect(phoneCloudAsks(phone.state.rows![m.workspaceId], 'c')).toEqual([]); // the chat screen's cards
    expect(boardRows(phone.state.rows!, {}, phone.device.publicKey, stack!.dir).flatMap((r) => Object.keys(r.asks))).toEqual([]);
    await phone.catchUp();
    expect(cloudTurnAsks(phone).map((a) => a.ask.header)).toContain('Canary-question-4c1?');
    expect(phoneCloudAsks(phone.state.rows![m.workspaceId], 'c').map((a) => a.askId).sort()).toEqual([...askIds].sort());
  });

  it('includes an answer given elsewhere: a fetch that failed is made again', async () => {
    const { mac, m, askBoth } = await setup();
    const { question, askIds } = await askBoth();
    const phone = await addPhone(stack!, mac);
    await readable(phone, m, askIds);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', askIds[0], WRITTEN)).view).toBe('applied');
    await question;
    await resolved();
    failRowFetch(phone);
    expect((await asks(phone, m))[askIds[0]]).toMatchObject({ resolvedBy: mac.device.publicKey, answer: null });
    expect((await asks(phone, m))[askIds[0]]).toMatchObject({ answer: WRITTEN });
    expect(phone.state.rows![m.workspaceId]!.asks[askIds[0]]!.answerDue).toBeUndefined();
  });
});

describe('an ask’s text on the cloud host', { timeout: 60_000 }, () => {
  it('is never in the journal, reaches a device through a page or a snapshot, and goes with the answer', async () => {
    const { mac, m, askBoth } = await setup();
    const { agent, question, permission, askIds } = await askBoth();
    await readable(mac, m, askIds); // journal pages: the Mac was already caught up
    const phone = await addPhone(stack!, mac);
    await readable(phone, m, askIds); // a first sync: a snapshot
    expect(existsSync(sealed(m))).toBe(true);
    for (const id of askIds) expect(journal()).toContain(id);

    expect((await answerWorkspaceAsk(phone, m.workspaceId, 'c', askIds[0], WRITTEN)).view).toBe('applied');
    expect((await question).text).toContain(WRITTEN);
    // Another device still says what was picked, from the host's memory.
    const onMac = (await asks(mac, m))[askIds[0]]!;
    expect(answeredText(onMac, { [phone.device.publicKey]: 'Phone' }, mac.device.publicKey, () => '10:42')).toBe(`Answered on your phone at 10:42: ${WRITTEN}`);
    expect(holding(stack!.dataDir)).toEqual([]);

    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', askIds[1], 'Allow')).view).toBe('applied');
    expect(await permission).toMatchObject({ behavior: 'allow' });
    await until(() => !existsSync(sealed(m)), 5000, 'the sealed copy gone');
    expect(holding(stack!.dataDir)).toEqual([]);
    agent.finish();
  });

  it('covers a plan the same way', async () => {
    const { mac, m, turn } = await setup();
    const agent = await turn('c', true);
    const plan = agent.tool('present_plan', { content: PLAN });
    await until(() => open(m).length === 1, 10_000, 'the plan');
    const id = open(m)[0]!.askId;
    expect((await asks(mac, m))[id]?.content).toMatchObject({ kind: 'plan', plan: PLAN });
    expect(holding(stack!.dataDir)).toEqual([]);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', id, 'Approve')).view).toBe('applied');
    expect((await plan).text).toContain('approved');
    await until(() => !existsSync(sealed(m)), 5000, 'the sealed copy gone');
    expect(holding(stack!.dataDir)).toEqual([]);
    agent.finish();
  });

  it('goes when the ask expires', async () => {
    const { m, turn } = await setup({ askHoldMs: 1500 });
    const agent = await turn();
    const permission = agent.canUseTool(COMMAND);
    await until(() => existsSync(sealed(m)), 5000, 'the sealed copy');
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(await permission).toMatchObject({ behavior: 'deny' });
    await until(() => !existsSync(sealed(m)), 5000, 'the sealed copy gone');
    expect(holding(stack!.dataDir)).toEqual([]);
    agent.finish();
  });

  it('goes with its chat', async () => {
    const { mac, m, turn, askBoth } = await setup();
    const other = await turn('other');
    void other.tool('ask_user', { questions: [{ question: 'Keep me?', options: [{ label: 'Yes' }, { label: 'No' }] }] }).catch(() => {});
    await until(() => existsSync(sealed(m, 'other')), 5000, 'the other chat’s copy');
    await askBoth();
    await until(() => existsSync(sealed(m)), 5000, 'the sealed copy');
    expect(holding(stack!.dataDir)).toEqual([]);

    expect((await workspaceOp(mac, m.workspaceId, 'archive', { chatId: 'c' })).view).toBe('applied');
    await until(() => !existsSync(sealed(m)), 5000, 'the sealed copy gone');
    expect(existsSync(sealed(m, 'other'))).toBe(true); // only that chat's
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('goes with its workspace, as soon as archiving starts', async () => {
    const { m, turn, askBoth } = await setup();
    await askBoth();
    await until(() => existsSync(sealed(m)), 5000, 'the sealed copy');
    ws!.workspaces.journalRow(m.workspaceId, {}, 'archived');
    expect(existsSync(join(stack!.dataDir, 'mirror', 'asks', hashName(m.workspaceId)))).toBe(false);
    ws!.workspaces.journalRow(m.workspaceId, { final: true }, 'archived');
    expect(holding(stack!.dataDir)).toEqual([]);
    // An ask that arrives afterwards keeps nothing.
    const late = await turn('late');
    void late.tool('ask_user', QUESTION).catch(() => {});
    await until(() => open(m).some((a) => a.chatId === 'late'), 5000, 'the late question');
    const id = open(m).find((a) => a.chatId === 'late')!.askId;
    await until(() => journal().includes(id), 5000, 'journaled');
    expect(existsSync(sealed(m, 'late'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('takes what an earlier release journaled out of the journal, keeping open asks readable', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const workspace = 'ws_old';
    const content = { kind: 'plan' as const, plan: PLAN, cut: false };
    const old = (kind: 'ask' | 'ask-resolved' | 'archived', body: Record<string, unknown>) => stack!.host.journal.append(kind, { ...body, workspace });
    const asked = (chatId: string, askId: string) => old('ask', { chatId, askId, header: 'Canary-head', options: ['Approve'], content });
    asked('c', 'q_open');
    asked('c', 'q_done');
    old('ask-resolved', { chatId: 'c', askId: 'q_done', by: 'someone', answer: WRITTEN });
    asked('gone', 'q_gone');
    old('archived', { chatId: 'gone' });
    expect(holding(stack.dataDir)).not.toEqual([]);
    await mac.catchUp();
    const gen = stack.host.journal.gen;
    const read = mac.state.digestQueue!.length;
    // While the Mac was away: a turn ended and another question was asked.
    stack.host.journal.append('turn', { workspace, chatId: 'c', turnId: 't2', state: 'done' });
    asked('c', 'q_unread');

    ws = await startWorkspaces(stack); // the upgraded host
    expect(holding(stack.dataDir)).toEqual([]);
    expect(stack.host.journal.gen).not.toBe(gen);
    expect(await mac.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'unknown-gen' });
    const rows = mac.state.rows![workspace]!.asks;
    expect(rows.q_open).toMatchObject({ header: 'Canary-head', content: { plan: PLAN }, resolvedBy: null });
    expect(rows.q_done).toMatchObject({ resolvedBy: 'someone', answer: WRITTEN }); // from the host’s memory, not its disk
    expect(rows.q_gone?.content).toBeUndefined();
    // The snapshot applies no entries, yet the Lead hears what was not read, and nothing twice.
    expect(mac.state.digestQueue!.slice(read).map((f) => f.fact)).toEqual(['turn completed', 'waits on the person']);
    // The new chain loads whole.
    const head = stack.host.journal.head;
    await stack.startHost();
    expect(stack.host.journal.head!.seq).toBeGreaterThanOrEqual(head!.seq);
    expect(stack.host.journal.all().find((e) => e.seq === head!.seq)?.hash).toBe(head!.hash);
  });

  it('keeps no answer in memory after Lock', async () => {
    const { mac, m, askBoth } = await setup();
    const { question, askIds } = await askBoth();
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', askIds[0], WRITTEN)).view).toBe('applied');
    await question;
    await resolved();
    const answer = () => stack!.host.workspace!.rows().find((r) => r.workspaceId === m.workspaceId)!.asks[askIds[0]]!.answer;
    expect(answer()).toBe(WRITTEN);
    await lockCloud(mac);
    expect(answer()).toBeNull();
  });

  it('keeps nothing a workspace said of its asks after Lock', async () => {
    const { mac, m, askBoth } = await setup();
    const { question, askIds } = await askBoth();
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', askIds[0], WRITTEN)).view).toBe('applied');
    await question;
    await resolved();
    // A workspace that reconnects is read again: the host then holds its asks and answers as it tells them.
    const live = (ws!.workspaces as unknown as { live: Map<string, unknown> }).live;
    await m.stop();
    m.start();
    await until(() => JSON.stringify([...live.values()]).includes(WRITTEN), 10_000, 'the row read');
    await lockCloud(mac);
    expect(JSON.stringify(stack!.host.workspace!.rows())).not.toMatch(/canary-/i);
  });

  it('goes at Lock', async () => {
    const { mac, m, askBoth } = await setup();
    const { askIds } = await askBoth();
    await readable(mac, m, askIds);
    await lockCloud(mac);
    expect(existsSync(join(stack!.dataDir, 'mirror'))).toBe(false);
    expect(existsSync(join(stack!.dataDir, 'mirror.key'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });
});
