import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockCloud, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { hashName } from './host/host-mirror-store.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * A chat's auto title (docs/system/self-hosted-cloud.md §26.1): a chat started
 * by a message with no title takes that message's opening as its title, so it
 * is the message's words. It is never readable on the cloud host's disk, goes
 * with its chat or workspace and at Lock, and still reaches every device.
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

const sealed = (workspaceId: string) => join(stack!.dataDir, 'mirror', 'titles', hashName(workspaceId));
const journal = () => readFileSync(join(stack!.dataDir, 'journal.jsonl'), 'utf8');

async function setup() {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  ws = await startWorkspaces(stack);
  const { spawner, started } = standInSpawner();
  const m = await ws.machine({ project: '/a', agent: 'claude', spawner });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  /** A chat started by a message with no title: its opening is the chat's title. */
  const start = async (chatId: string, text: string) => {
    const n = started.length + 1;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text })).view).toBe('applied');
    await until(() => started.length === n, 10_000, `turn ${n}`);
    started[n - 1]!.finish();
  };
  const hostTitle = (chatId: string) => stack!.host.workspace!.rows().find((r) => r.workspaceId === m.workspaceId)?.chats[chatId]?.title;
  const titles = async (device: CloudClient) => {
    await device.catchUp();
    return Object.fromEntries(Object.values(device.state.rows![m.workspaceId]!.chats).map((c) => [c.chatId, c.title ?? null]));
  };
  await mac.catchUp();
  return { mac, m, start, hostTitle, titles };
}

describe('a chat’s auto title, on the cloud host', { timeout: 90_000 }, () => {
  it('is in no file, and reaches a device through a page or a snapshot', async () => {
    const { mac, start, hostTitle, titles } = await setup();
    await start('c', 'Canary-auto-title-1 please look');
    await until(() => hostTitle('c') === 'Canary-auto-title-1 please look', 10_000, 'the title on the host’s rows');
    expect(journal()).toContain('"autoTitle":true');
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(await titles(mac)).toEqual({ c: 'Canary-auto-title-1 please look' });
    expect(await titles(await addPhone(stack!, mac))).toEqual({ c: 'Canary-auto-title-1 please look' });
    expect(mac.state.rows![Object.keys(mac.state.rows!)[0]!]!.chats.c!.titleDue).toBeUndefined();
  });

  it('is asked for once when the fetch finds none, and the chat shows its workspace’s title', async () => {
    const { mac, m, start, hostTitle, titles } = await setup();
    await start('c', 'Canary-auto-title-2');
    await until(() => hostTitle('c') !== undefined, 10_000, 'the title on the host’s rows');
    // A host that lost the words (a damaged file) has nothing more to give.
    stack!.host.journal.append('row', { workspace: m.workspaceId, chatId: 'other', autoTitle: true });
    const sent: string[] = [];
    const real = mac.request.bind(mac);
    mac.request = (message, types, timeoutMs) => (sent.push(String(message.type)), real(message, types, timeoutMs));
    expect(await titles(mac)).toMatchObject({ c: 'Canary-auto-title-2', other: null });
    const asked = sent.filter((t) => t === 'workspace-row').length;
    expect(asked).toBeGreaterThan(0);
    await titles(mac);
    expect(sent.filter((t) => t === 'workspace-row')).toHaveLength(asked);
  });

  it('goes with its chat, then with its workspace', async () => {
    const { mac, m, start, hostTitle } = await setup();
    await start('c', 'Canary-auto-title-c');
    await start('other', 'Canary-auto-title-other');
    await until(() => hostTitle('other') !== undefined, 10_000, 'the titles on the host’s rows');
    expect((await workspaceOp(mac, m.workspaceId, 'archive', { chatId: 'c' })).view).toBe('applied');
    await until(() => journal().includes('"kind":"archived"'), 10_000, 'the archive');
    expect(holding(stack!.dataDir)).toEqual([]);
    expect(hostTitle('other')).toBe('Canary-auto-title-other');
    expect(existsSync(sealed(m.workspaceId))).toBe(true);
    ws!.workspaces.journalRow(m.workspaceId, {}, 'archived');
    expect(existsSync(sealed(m.workspaceId))).toBe(false);
  });

  it('goes at Lock', async () => {
    const { mac, start, hostTitle } = await setup();
    await start('c', 'Canary-auto-title-lock');
    await until(() => hostTitle('c') !== undefined, 10_000, 'the title on the host’s rows');
    await lockCloud(mac);
    expect(existsSync(join(stack!.dataDir, 'mirror'))).toBe(false);
    expect(holding(stack!.dataDir)).toEqual([]);
  });

  it('is taken out of what an earlier release journaled, keeping it readable', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const workspace = 'ws_old';
    const row = (chatId: string, title: string) => stack!.host.journal.append('row', { workspace, chatId, title, autoTitle: true, state: 'open' });
    row('c', 'Canary-old-title');
    row('gone', 'Canary-gone-title');
    stack.host.journal.append('row', { workspace, chatId: 'named', title: 'A title someone gave' });
    stack.host.journal.append('archived', { workspace, chatId: 'gone' });
    expect(holding(stack.dataDir)).not.toEqual([]);
    const gen = stack.host.journal.gen;

    ws = await startWorkspaces(stack); // the upgraded host
    expect(holding(stack.dataDir)).toEqual([]);
    expect(stack.host.journal.gen).not.toBe(gen);
    expect(journal()).toContain('A title someone gave');
    await mac.catchUp();
    const chats = mac.state.rows![workspace]!.chats;
    expect(chats.c!.title).toBe('Canary-old-title');
    expect(chats.gone!.title).toBeUndefined();
    expect(chats.named!.title).toBe('A title someone gave');
  });
});
