import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readOrchestratorSync } from '../store/orchestrator-sync.js';
import { answerWorkspaceAsk, lockCloud, workspaceOp } from './client/client-flows.js';
import { readWorkspacePage } from './client/queue-client.js';
import { cloudDocsIn, cloudNotesIn, rowDocId } from './cloud-docs.js';
import { hashName } from './host/host-mirror-store.js';
import { macCloudDocs } from './mac-docs.js';
import { processCloudRows } from './mac-rows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';

/**
 * What a cloud chat shows its person (docs/system/self-hosted-cloud.md §26.1):
 * artifacts, forms and notes for the orchestrator. Their titles and text live
 * in the chat only, never in the cloud host's journal.
 */

let stack: CloudStack | undefined;
let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;

afterEach(async () => {
  await ws?.close();
  await stack?.close();
  ws = undefined;
  stack = undefined;
});

async function setup() {
  stack = await startCloudStack();
  const { mac } = await approveAsOwner(stack);
  ws = await startWorkspaces(stack);
  const { spawner, started } = standInSpawner();
  const m = await ws.machine({ project: '/a', agent: 'claude', spawner });
  m.start();
  await until(() => m.host.connected, 5000, 'connected');
  const turn = async (chatId: string) => {
    const n = started.length + 1;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text: 'go' })).view).toBe('applied');
    await until(() => started.length === n, 10_000, `turn ${n}`);
    return started[n - 1]!;
  };
  const row = async (chatId: string) => (await mac.catchUp(), mac.state.rows![m.workspaceId]!.chats[chatId]!);
  const page = async (chatId: string) => (await readWorkspacePage(mac, m.workspaceId, chatId))?.page.messages ?? [];
  await mac.catchUp(); // synced once: facts queue from here on, as on a Mac that was already on
  return { mac, m, turn, row, page };
}

/** Every file under `dir` that holds `text` as written. */
function holding(dir: string, text: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holding(path, text);
    return readFileSync(path).includes(text) ? [path] : [];
  });
}

const copyOf = (workspaceId: string, chatId?: string) => join(stack!.dataDir, 'mirror', 'w', hashName(workspaceId), ...(chatId ? [hashName(chatId)] : []));

const TITLE = 'Canary-title-7f3';
const NOTE = 'Canary-note-9a1';

describe('what a cloud chat shows', { timeout: 60_000 }, () => {
  it('lists ids on the row, keeps one entry through updates, and asks without quoting the document', async () => {
    const { mac, m, turn, row, page } = await setup();
    const agent = await turn('c');

    const first = await agent.call('present_artifact', { title: TITLE, type: 'markdown', content: 'one' });
    const id = (JSON.parse(first.text) as { artifact_id: string }).artifact_id;
    await agent.call('present_artifact', { title: `${TITLE} v2`, type: 'markdown', content: 'two', artifact_id: id });
    const form = await agent.call('present_schema', { title: 'People', records: [{ name: 'Ada' }] });
    const paneId = (JSON.parse(form.text) as { pane_id: string }).pane_id;
    await agent.call('present_schema', { title: 'People', pane_id: paneId, records: [{ name: 'Bo' }] });
    await agent.call('present_artifact', { title: 'Build', type: 'log', content: 'step 1', artifact_id: 'log' });
    await agent.call('present_artifact', { title: 'Build', type: 'log', content: 'step 2', artifact_id: 'log', mode: 'append' });

    expect((await row('c')).docs).toEqual([{ id: rowDocId(`artifact:${id}`), kind: 'artifact' }, { id: rowDocId(`schema:${paneId}`), kind: 'schema' }, { id: rowDocId('artifact:log'), kind: 'artifact' }]);
    expect(cloudDocsIn(await page('c')).map((d) => [d.title, d.content])).toEqual([
      [`${TITLE} v2`, 'two'],
      ['People', '| name |\n| --- |\n| Bo |'],
      ['Build', 'step 1\nstep 2'],
    ]);
    const read = await macCloudDocs(() => mac).shown(m.workspaceId, 'c', { docs: [rowDocId('artifact:log')] });
    expect(read).toMatchObject({ ok: true, docs: [{ title: `${TITLE} v2` }, { title: 'People' }, { content: 'step 1\nstep 2' }] });

    // Nothing that could not be shown reports success.
    for (const input of [{ title: 'Empty' }, { title: 'Far', datasource: 'brightsy', resource_id: 'r1' }]) {
      expect(await agent.tool('present_schema', input)).toMatchObject({ isError: true, text: expect.stringContaining('is Mac-only') });
    }
    expect(await agent.tool('present_files', { path: '/docs' })).toMatchObject({ isError: true, text: expect.stringContaining('nothing was shown') });
    // A `$file:` path would be read from whichever disk shows it.
    expect(await agent.tool('present_artifact', { title: 'Keys', type: 'markdown', content: '$file:/Users/me/.ssh/id_ed25519' })).toMatchObject({ isError: true, text: expect.stringContaining('cannot present a file by path') });

    // A decision waits for a signed answer; the ask is journaled, so it quotes no title and no field.
    const decided = agent.tool('present_schema', { title: TITLE, records: [{ secret: 'Canary-field' }], needs_decision: true });
    await until(() => m.host.store.allAsks().some((a) => a.state === 'open'), 10_000, 'an ask');
    const ask = m.host.store.allAsks().find((a) => a.state === 'open')!;
    expect(holding(stack!.dataDir, TITLE)).toEqual([]);
    expect(holding(stack!.dataDir, 'Canary-field')).toEqual([]);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'c', ask.askId, 'Submit')).view).toBe('applied');
    expect(await decided).toMatchObject({ isError: false, text: expect.stringContaining('The person answered: Submit (pane_id: ') });
    agent.finish();
  });

  it('journals a hash of the id the agent chose', async () => {
    const { turn, row, page } = await setup();
    const agent = await turn('c');
    await agent.call('present_artifact', { title: 'Plan', type: 'markdown', content: 'x', artifact_id: 'Canary-id-acme' });
    await agent.call('present_schema', { title: 'People', pane_id: 'Canary-pane-acme', records: [{ name: 'Ada' }] });
    expect((await row('c')).docs).toEqual([{ id: rowDocId('artifact:Canary-id-acme'), kind: 'artifact' }, { id: rowDocId('schema:Canary-pane-acme'), kind: 'schema' }]);
    // The chat keeps the id itself, so an update still finds its document.
    expect(cloudDocsIn(await page('c')).map((d) => d.id)).toEqual(['artifact:Canary-id-acme', 'schema:Canary-pane-acme']);
    for (const id of ['Canary-id-acme', 'Canary-pane-acme']) expect(holding(stack!.dataDir, id)).toEqual([]);
    agent.finish();
  });

  it('refuses what a page could not carry whole, and says nothing was shown', async () => {
    const { turn, row, page } = await setup();
    const agent = await turn('c');
    const show = (id: string, chars: number) => agent.call('present_artifact', { title: id, type: 'markdown', content: 'd'.repeat(chars), artifact_id: id });
    expect(await show('huge', 200_000)).toMatchObject({ isError: true, text: expect.stringContaining('Nothing was shown') });
    expect(await show('first', 90_000)).toMatchObject({ isError: false });
    // Only the latest revision counts.
    expect(await show('first', 90_000)).toMatchObject({ isError: false });
    // The turn's documents share the page: a second one that no longer fits is refused.
    expect(await show('second', 90_000)).toMatchObject({ isError: true, text: expect.stringContaining('already used') });
    // Notes have their own share, so a full page of documents never blocks one.
    expect(await agent.call('notify_orchestrator', { message: 'n'.repeat(1500), reason: 'blocked' })).toMatchObject({ isError: false });
    expect((await row('c')).docs).toEqual([{ id: rowDocId('artifact:first'), kind: 'artifact' }]);
    expect(cloudDocsIn(await page('c')).map((d) => [d.title, d.content.length])).toEqual([['first', 90_000]]);
    agent.finish();

    // The next turn starts with a whole page again.
    const next = await turn('c');
    expect(await next.call('present_artifact', { title: 'second', type: 'markdown', content: 'd'.repeat(90_000) })).toMatchObject({ isError: false });
    next.finish();
  });

  it('keeps notes to their own share, and counts every piece of a log', async () => {
    const { turn } = await setup();
    const agent = await turn('c');
    const note = (i: number) => agent.call('notify_orchestrator', { message: `${i}`.padEnd(1500, 'n') });
    const sent: boolean[] = [];
    for (let i = 0; i < 8; i++) sent.push(!(await note(i)).isError);
    expect(sent.indexOf(false)).toBeGreaterThanOrEqual(3);
    expect(await note(9)).toMatchObject({ isError: true, text: expect.stringContaining('Nothing was sent') });
    const chunk = (c: string) => agent.call('present_artifact', { title: 'Log', type: 'log', content: c.repeat(60_000), artifact_id: 'log' });
    expect(await chunk('a')).toMatchObject({ isError: false });
    expect(await chunk('b')).toMatchObject({ isError: false });
    expect(await chunk('c')).toMatchObject({ isError: true, text: expect.stringContaining('already used') });
    agent.finish();
  });

  it('tells the Lead the newest three notes, read from the chat', async () => {
    const { mac, turn, row } = await setup();
    const agent = await turn('c');
    for (let i = 1; i <= 5; i++) await agent.call('notify_orchestrator', { message: `${NOTE} ${i}` });
    expect(await agent.call('notify_orchestrator', { message: 'x'.repeat(1500), reason: 'input-required' })).toMatchObject({ isError: false, text: expect.stringContaining('your orchestrator is told when their Mac is connected') });
    expect((await row('c')).notes!.map((n) => n.reason)).toEqual(['blocked', 'blocked', 'input-required']);

    await processCloudRows(mac, { dir: mkdtempSync(join(tmpdir(), 'lead-')), leadId: () => 'lead_notes' });
    const notes = readOrchestratorSync('lead_notes').events.flatMap((e) => (e.kind === 'cloud' && e.fact === 'sent you a note' ? [e.note] : []));
    expect(notes).toEqual([`${NOTE} 4`, `${NOTE} 5`, 'x'.repeat(1500)]);
    expect(mac.state.digestQueue!.filter((f) => f.noteId)).toEqual([]);
    agent.finish();
  });

  it('leaves no title or note in the host’s files in clear, and deletes its copy on archive and on Lock', async () => {
    const { mac, m, turn, row, page } = await setup();
    for (const chatId of ['a', 'b']) {
      const agent = await turn(chatId);
      await agent.call('present_artifact', { title: TITLE, type: 'markdown', content: 'body', artifact_id: chatId });
      await agent.call('notify_orchestrator', { message: NOTE });
      agent.finish();
      await until(() => existsSync(copyOf(m.workspaceId, chatId)), 10_000, `the copy of ${chatId}`);
    }
    // Kept, and readable through the host, but sealed on its disk.
    expect(cloudNotesIn(await page('a')).map((n) => n.message)).toEqual([NOTE]);
    for (const text of [TITLE, NOTE]) expect(holding(stack!.dataDir, text)).toEqual([]);
    expect(holding(stack!.dataDir, rowDocId('artifact:a')).length).toBeGreaterThan(0); // the journal, ids only
    expect(holding(stack!.dataDir, 'artifact:a')).toEqual([]); // and hashed ones

    // Archiving a chat drops its copy and its row's list, and a later read keeps no new one.
    expect((await workspaceOp(mac, m.workspaceId, 'archive', { chatId: 'a' })).view).toBe('applied');
    await until(() => !existsSync(copyOf(m.workspaceId, 'a')), 5000, 'the copy of a gone');
    expect(await row('a')).toMatchObject({ archived: true });
    expect((await row('a')).docs).toBeUndefined();
    expect((await row('a')).notes).toBeUndefined();
    await page('a');
    expect(existsSync(copyOf(m.workspaceId, 'a'))).toBe(false);

    // Archiving the workspace drops every copy it had.
    expect(existsSync(copyOf(m.workspaceId, 'b'))).toBe(true);
    ws!.workspaces.journalRow(m.workspaceId, { final: true }, 'archived');
    expect(existsSync(copyOf(m.workspaceId))).toBe(false);
    expect((await row('b')).docs).toBeUndefined();

    // Lock removes the mirror and its key with everything else.
    const other = await turn('d');
    await other.call('present_artifact', { title: TITLE, type: 'markdown', content: 'body' });
    other.finish();
    await until(() => existsSync(copyOf(m.workspaceId, 'd')), 10_000, 'a copy again');
    await lockCloud(mac);
    await until(() => !existsSync(join(stack!.dataDir, 'mirror')), 5000, 'locked');
    expect(existsSync(join(stack!.dataDir, 'mirror.key'))).toBe(false);
    for (const text of [TITLE, NOTE]) expect(holding(stack!.dataDir, text)).toEqual([]);
  });
});
