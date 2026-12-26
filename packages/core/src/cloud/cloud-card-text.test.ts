import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addClient, answerCard, lockCloud, workspaceOp } from './client/client-flows.js';
import { CLIENT_CAPS, type CloudClient, type CloudClientOptions } from './client/cloud-client.js';
import { MemoryClientStore } from './client/client-state.js';
import { openMcpAsks } from './client/mcp-asks.js';
import { openWriteAsks } from './client/assistants.js';
import { SEALED_CARD_TITLE } from './host/host-card-text.js';
import { openCards, raiseCard, type CardSpec } from './host/host-journal-ops.js';
import { hashName } from './host/host-mirror-store.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { boardRows } from './mac-rows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { DirectSpawner, type AgentSpawner } from './workspace/workspace-host.js';

/**
 * A note left for the Mac and an approval card say things an agent wrote
 * (docs/system/self-hosted-cloud.md §26.1): neither is readable on the cloud
 * host's disk. The journal holds ids, and the words are encrypted and go when
 * the note or card ends, with its chat or workspace, and at Lock. Each test
 * scans every file the host has.
 */

let stack: CloudStack | undefined;
let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;

afterEach(async () => {
  await ws?.close();
  await stack?.close();
  ws = undefined;
  stack = undefined;
});

/** Every file under `dir` that holds any canary as written. */
function holding(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holding(path);
    return /canary-/i.test(readFileSync(path, 'latin1')) ? [path] : [];
  });
}

const journal = () => readFileSync(join(stack!.dataDir, 'journal.jsonl'), 'utf8');
const sealedCard = (askId: string) => join(stack!.dataDir, 'mirror', 'cards', hashName(askId));
const sealedNotes = (workspaceId: string) => join(stack!.dataDir, 'mirror', 'notes', hashName(workspaceId));

/** One card of each sealed kind, for `workspace`, each saying something only it says. */
const cards = (workspace: string): CardSpec[] => [
  { askId: 'w-1', kind: 'mcp-write', fields: { serverId: 's', tool: 'delete_issue', argsSha256: 'A'.repeat(43), workspace, launch: 'l1' }, display: { title: 'Allow delete_issue on Canary-server?', detail: 'Canary-arguments' } },
  { askId: 'gm-1', kind: 'merge', fields: { repo: 'o/r', pr: 7, base: 'main', headSha: 'b'.repeat(40), method: 'squash', workspace }, display: { title: 'Merge PR #7?', detail: 'o/r into main: Canary-pr-title', origin: 'workspace' } },
  { askId: 'merge-1', kind: 'merge', fields: { repo: 'o/r', pr: 8, base: 'main', headSha: 'c'.repeat(40), method: 'squash', workspace }, display: { title: 'Merge PR #8?', detail: 'Asked by an assistant (Canary-client).' } },
  { askId: 'archive-1', kind: 'archive', fields: { workspaceId: workspace, machineId: 'm1', volumeId: 'v1' }, display: { title: 'Archive a cloud workspace?', detail: 'Asked by an assistant (Canary-archiver).' } },
];

const WORDS = ['Canary-arguments', 'Canary-pr-title', 'Canary-client', 'Canary-archiver'];

/** What a device shows for every card: the workspace's own asks and the assistant's. */
function shown(device: CloudClient): string {
  return JSON.stringify([openMcpAsks(device), openWriteAsks(device)]);
}

/** A device that reads all four cards, while the host's disk holds none of their words. */
async function readable(device: CloudClient) {
  await device.catchUp();
  for (const word of WORDS) expect(shown(device)).toContain(word);
  expect(openMcpAsks(device).map((a) => a.askId).sort()).toEqual(['gm-1', 'w-1']);
  expect(holding(stack!.dataDir)).toEqual([]);
}

async function host() {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  await mac.catchUp();
  return { mac, raise: (workspace = 'ws_a') => cards(workspace).forEach((c) => raiseCard(stack!.host, c)) };
}

/** A phone with an open session: `journal` 1 is the app as released, which reads words from journal entries and snapshots only. */
async function enroll(mac: CloudClient, journal: number, onEvent?: CloudClientOptions['onEvent']) {
  const store = new MemoryClientStore({ pinnedHostKey: stack!.execKey(), bootstrapKey: mac.state.bootstrapKey });
  const device = stack!.client({ store, credentials: { sessionTokens: [stack!.phoneSession] }, caps: { ...CLIENT_CAPS, journal }, ...(onEvent ? { onEvent } : {}) });
  await addClient(mac, device.device.publicKey, 'Phone');
  await device.connect();
  await device.openSession();
  await device.catchUp();
  return device;
}

describe('an approval card’s words on the cloud host', { timeout: 60_000 }, () => {
  it('are in no file, reach a device through a page or a snapshot, and go with each answer', async () => {
    const { mac, raise } = await host();
    raise();
    await readable(mac); // journal pages
    const phone = await addPhone(stack!, mac);
    await readable(phone); // a first sync: a snapshot
    for (const c of cards('ws_a')) expect(existsSync(sealedCard(c.askId))).toBe(true);
    expect(journal()).toContain('delete_issue'); // what a device signs is still there

    for (const [askId, device, decision] of [['w-1', mac, 'allow'], ['gm-1', mac, 'deny'], ['merge-1', phone, 'deny'], ['archive-1', phone, 'deny']] as const) {
      expect((await answerCard(device, askId, decision)).view).toBe('applied');
      expect(existsSync(sealedCard(askId))).toBe(false);
    }
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('go when the held call gives up', async () => {
    const { mac } = await host();
    const gate = stack!.host.mcpBroker.gate;
    gate.askMs = 1500;
    const call = gate.request({ serverId: 's', serverName: 'Canary-server', tool: 'delete_issue', argsSha256: 'A'.repeat(43), argsSummary: 'Canary-arguments', workspace: 'ws_a', launch: 'l1', destination: 'd' }, new AbortController().signal);
    const [askId] = gate.held;
    await mac.catchUp();
    expect(openMcpAsks(mac)).toMatchObject([{ askId, detail: 'Canary-arguments' }]);
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(await call).toMatchObject({ ok: false, outcome: 'timeout' });
    expect(existsSync(sealedCard(askId!))).toBe(false);
  });

  it('reach an app from before this in a snapshot, which can approve them', async () => {
    const { mac, raise } = await host();
    const old = await enroll(mac, 1);
    raise();
    expect(await old.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'asks-in-rows' });
    for (const word of WORDS) expect(shown(old)).toContain(word);
    expect(shown(old)).not.toContain(SEALED_CARD_TITLE);
    for (const c of cards('ws_a')) expect((await answerCard(old, c.askId, 'allow')).view).toBe('applied');
    expect(await old.catchUp()).toMatchObject({ path: 'pages' }); // nothing left to read: pages as before
  });

  it('cannot be allowed when they cannot be read; they can still be denied', async () => {
    const { mac, raise } = await host();
    raise();
    rmSync(sealedCard('w-1'));
    await mac.catchUp();
    expect(await answerCard(mac, 'w-1', 'allow')).toMatchObject({ view: 'refused', outcome: { reason: 'this request’s details could not be read' } });
    expect(openCards(stack!.host)['w-1']).toBeDefined();
    expect((await answerCard(mac, 'w-1', 'deny')).view).toBe('applied');
  });

  it('come with the journal page that carries the card', async () => {
    const { mac, raise } = await host();
    let first: string | null = null;
    let watching = false;
    const phone: CloudClient = await enroll(mac, CLIENT_CAPS.journal, (event) => {
      if (event.kind === 'journal' && watching && first === null) first = shown(phone);
    });
    raise();
    for (let i = 0; i < 600; i++) stack!.host.journal.append('row', { workspace: 'ws_a', title: `t${i}` }); // a second page
    watching = true;
    expect(await phone.catchUp()).toMatchObject({ path: 'pages' });
    for (const word of WORDS) expect(first).toContain(word);
  });

  it('go with their workspace, as soon as archiving starts', async () => {
    const { mac, raise } = await host();
    ws = await startWorkspaces(stack!);
    raise('ws_a');
    raiseCard(stack!.host, { ...cards('ws_b')[0]!, askId: 'w-other' });
    ws.workspaces.journalRow('ws_a', {}, 'archived');
    expect(Object.keys(openCards(stack!.host)).filter((id) => !id.startsWith('approve'))).toEqual(['w-other']); // another workspace's card stays
    for (const c of cards('ws_a')) expect(existsSync(sealedCard(c.askId))).toBe(false);
    await mac.catchUp();
    expect(openMcpAsks(mac).map((a) => a.askId)).toEqual(['w-other']);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('go at Lock', async () => {
    const { mac, raise } = await host();
    raise();
    await readable(mac);
    await lockCloud(mac);
    expect(existsSync(join(stack!.dataDir, 'mirror'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('are taken out of what an earlier release wrote, keeping open cards readable', async () => {
    const { mac } = await host();
    // As released: the words in `cards.json` and in the journal.
    const old = Object.fromEntries(cards('ws_a').map((c) => [c.askId, c]));
    writeFileSync(join(stack!.dataDir, 'cards.json'), JSON.stringify(old));
    for (const c of Object.values(old)) stack!.host.journal.append('ask', { askId: c.askId, kind: c.kind, boot: stack!.host.boot, fields: c.fields, display: c.display });
    expect(holding(stack!.dataDir)).not.toEqual([]);
    const gen = stack!.host.journal.gen;

    await stack!.startHost(); // the upgraded host
    await until(() => stack!.host.relayMerged, 5000, 'restarted host merged');
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(stack!.host.journal.gen).not.toBe(gen);
    // A boot drops the cards whose call ended with the process; an assistant's are raised again, readable.
    expect(Object.keys(openCards(stack!.host)).filter((id) => !id.startsWith('approve')).sort()).toEqual(['archive-1', 'merge-1']);
    expect(existsSync(sealedCard('w-1'))).toBe(false);
    await mac.openSession();
    await mac.attest();
    await mac.catchUp();
    expect(JSON.stringify(openWriteAsks(mac))).toContain('Canary-client');
    expect(openWriteAsks(mac).map((a) => a.title)).not.toContain(SEALED_CARD_TITLE);
  });
});

/** A workspace whose stand-in agent leaves notes; git and setup run for real. */
async function noteHost() {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  ws = await startWorkspaces(stack);
  const stand = standInSpawner();
  const direct = new DirectSpawner();
  const spawner: AgentSpawner = { spawn: (spec) => (spec.argv.includes('--mcp-config') ? stand.spawner : direct).spawn(spec), killAll: () => direct.killAll() };
  const m = await ws.machine({ project: '/a', agent: 'claude', spawner });
  const checkout = join(m.dir, 'checkout');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: checkout });
  mkdirSync(join(checkout, '.sideboard'), { recursive: true });
  writeFileSync(join(checkout, '.sideboard/settings.toml'), '[scripts.run.game]\ncommand = "run"\navailable_in = ["local"]\n\n[scripts.run.test]\ncommand = "test"\n');
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  const turn = async (chatId: string) => {
    const n = stand.started.length + 1;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text: 'go' })).view).toBe('applied');
    await until(() => stand.started.length === n, 20_000, `turn ${n}`);
    const agent = stand.started[n - 1]!;
    return { agent, leave: (script: string, note: string) => agent.tool('leave_note_for_mac', { script, note }) };
  };
  const notes = async (device: CloudClient) => {
    await device.catchUp();
    return Object.values(device.state.rows![m.workspaceId]!.notes ?? {}).map((n) => `${n.script}: ${n.text}`).sort();
  };
  await mac.catchUp();
  return { mac, m, turn, notes };
}

describe('the words of a note left for the Mac, on the cloud host', { timeout: 90_000 }, () => {
  it('are in no file, reach a device through a page or a snapshot, and go when a newer note replaces them', async () => {
    const { mac, m, turn, notes } = await noteHost();
    const { agent, leave } = await turn('c');
    expect((await leave('game', 'Canary-note-one')).text).toContain('Left for the Mac');
    await until(() => existsSync(sealedNotes(m.workspaceId)), 10_000, 'the sealed copy');
    expect(await notes(mac)).toEqual(['game: Canary-note-one']);
    const phone = await addPhone(stack!, mac);
    expect(await notes(phone)).toEqual(['game: Canary-note-one']);
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(journal()).toContain('"script":"game"');

    expect((await leave('game', 'Canary-note-two')).text).toContain('replaces');
    await until(() => (journal().match(/"kind":"note"/g)?.length ?? 0) === 2, 10_000, 'the second note');
    expect(await notes(mac)).toEqual(['game: Canary-note-two']);
    expect(holding(stack!.dataDir)).toEqual([]);
    agent.finish();
  });

  it('reach an app from before this with the rows, never as a blank note', async () => {
    const { mac, m, turn } = await noteHost();
    const store = new MemoryClientStore({ pinnedHostKey: stack!.execKey(), bootstrapKey: mac.state.bootstrapKey });
    const old = stack!.client({ store, credentials: { sessionTokens: [stack!.phoneSession] }, caps: { ...CLIENT_CAPS, journal: 2 } });
    await addClient(mac, old.device.publicKey, 'Old phone');
    await old.connect();
    await old.openSession();
    await old.catchUp();
    const { agent, leave } = await turn('c');
    await leave('game', 'Canary-note-old');
    await until(() => journal().includes('"kind":"note"'), 10_000, 'the note journaled');
    expect(await old.catchUp()).toMatchObject({ path: 'snapshot', snapshotReason: 'asks-in-rows' });
    expect(Object.values(old.state.rows![m.workspaceId]!.notes!).map((n) => n.text)).toEqual(['Canary-note-old']);
    agent.finish();
  });

  it('are not shown until they arrive', async () => {
    const { mac, turn } = await noteHost();
    const { agent, leave } = await turn('c');
    await leave('game', 'Canary-note-late');
    await until(() => journal().includes('"kind":"note"'), 10_000, 'the note journaled');
    const real = mac.request.bind(mac);
    let busy = true;
    mac.request = (message, types, timeoutMs) => (busy && message.type === 'workspace-row' ? Promise.reject(new Error('cloud host busy')) : real(message, types, timeoutMs));
    const waiting = () => boardRows(mac.state.rows!, {}, mac.device.publicKey, stack!.dir).flatMap((r) => r.waitingNotes.map((n) => n.text));
    await mac.catchUp();
    expect(waiting()).toEqual([]);
    busy = false;
    await mac.catchUp();
    expect(waiting()).toEqual(['Canary-note-late']);
    agent.finish();
  });

  it('go with their chat, then with their workspace', async () => {
    const { mac, m, turn, notes } = await noteHost();
    const first = await turn('c');
    await first.leave('game', 'Canary-note-c');
    first.agent.finish();
    const second = await turn('other');
    await second.leave('test', 'Canary-note-other');
    second.agent.finish();
    await expect.poll(() => notes(mac), { timeout: 10_000 }).toHaveLength(2);

    expect((await workspaceOp(mac, m.workspaceId, 'archive', { chatId: 'c' })).view).toBe('applied');
    await until(() => journal().includes('"kind":"archived"'), 10_000, 'the archive');
    const phone = await addPhone(stack!, mac);
    expect(await notes(phone)).toEqual(['test: Canary-note-other']); // that chat's note left the row, never blank
    expect(holding(stack!.dataDir)).toEqual([]);
    // The workspace still has its own copy, and tells the host of it when it reconnects.
    await m.stop();
    m.start();
    const live = (ws!.workspaces as unknown as { live: Map<string, unknown> }).live;
    await until(() => JSON.stringify([...live.values()]).includes('Canary-note-c'), 10_000, 'the row read');
    expect(await notes(await addPhone(stack!, mac, 'Phone 2'))).toEqual(['test: Canary-note-other']);

    ws!.workspaces.journalRow(m.workspaceId, {}, 'archived');
    expect(existsSync(sealedNotes(m.workspaceId))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('go at Lock', async () => {
    const { mac, turn, notes } = await noteHost();
    const { leave } = await turn('c');
    await leave('game', 'Canary-note-lock');
    await expect.poll(() => notes(mac), { timeout: 10_000 }).toHaveLength(1);
    await lockCloud(mac);
    expect(existsSync(join(stack!.dataDir, 'mirror'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('are taken out of what an earlier release journaled, keeping them readable', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const workspace = 'ws_old';
    const note = (noteId: string, chatId: string, script: string, text: string) => stack!.host.journal.append('note', { workspace, noteId, chatId, script, text, branch: 'main', sha: 'abc1234', at: Date.now() });
    note('n_live', 'c', 'game', 'Canary-old-note');
    note('n_gone', 'gone', 'test', 'Canary-gone-note');
    stack.host.journal.append('archived', { workspace, chatId: 'gone' });
    expect(holding(stack.dataDir)).not.toEqual([]);
    const gen = stack.host.journal.gen;

    ws = await startWorkspaces(stack); // the upgraded host
    expect(holding(stack.dataDir)).toEqual([]);
    expect(stack.host.journal.gen).not.toBe(gen);
    await mac.catchUp();
    const kept = mac.state.rows![workspace]!.notes!;
    expect(kept.n_live!.text).toBe('Canary-old-note');
    expect(kept.n_gone).toBeUndefined();
  });
});
