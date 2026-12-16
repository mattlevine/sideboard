import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resumeSession } from './client/client-flows.js';
import { adoptWithClient, cloudChatOwners, parseAdoptInput } from './cloud-adopt.js';
import { processCloudRows } from './mac-rows.js';
import { canary, until } from './testing/cloud-stack.js';
import { call, connectorEnv, mcpClient, signIn, type ConnectorEnv } from './testing/connector-env.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { peekSyncDigest } from '../orchestrator/sync-digest.js';
import { readOrchestratorSync } from '../store/orchestrator-sync.js';

/**
 * S3b and the Mac's Lead (docs/system/self-hosted-cloud.md §17.3, check 12):
 * what an assistant did while the Mac was off reaches the Lead as a structured
 * fact with its origin (never a title, a reply or the assistant's name), and
 * `adopt_chat` is a compare-and-set that a stale `expectedOwner` loses.
 * The cloud companion is S3b-e.
 */

let env: ConnectorEnv | null = null;
let dataDir = '';
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sideboard-s3b-lead-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
});
afterEach(async () => {
  await env?.close();
  env = null;
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function lead() {
  const t = { ...createEmptyThread({ title: 'Lead', sourceType: 'orchestration', sourceRef: 'Lead', branchName: 'global', worktreePath: '/tmp/global', repoPath: GLOBAL_WORKSPACE_ID, agent: 'claude' }), status: 'idle' as const };
  writeThread(t);
  return readThread(t.id)!;
}

describe('S3b: the Lead learns facts, and adopts by compare-and-set', () => {
  it('(s3b check 12, partial: the Lead’s digest and adopt_chat; the cloud companion is S3b-e) work an assistant started while the Mac was off reaches the Lead as structured facts with no title; adopt_chat with a stale expectedOwner is refused', async () => {
    env = await connectorEnv();
    // The Mac was online and caught up (as it does every few seconds), then went off.
    await env.mac.catchUp();
    env.mac.close();
    const TITLE = canary();
    const s = await signIn(env);
    const c = await mcpClient(env, s.access);
    const projects = (await call(c, 'read_board')).structuredContent!.projects as { id: string }[];
    const ws = ((await call(c, 'create_workspace', { project: projects[0]!.id, repo: 'acme/app', title: TITLE })).structuredContent as { id: string }).id;
    await call(c, 'send_to_chat', { workspaceId: ws, text: `${TITLE} please` });
    await call(c, 'wait_for_turn', { workspaceId: ws, timeoutSeconds: 20 });
    await until(() => env!.stack.host.workspace?.rows().find((r) => r.workspaceId === ws)?.chats.main?.owner?.startsWith('connector:') === true, 5000, 'owned by the grant');

    // The Mac comes back: its Lead's next digest has the facts, with the origin as an enum and no title.
    const theLead = lead();
    await resumeSession(env.mac);
    await env.mac.catchUp();
    await processCloudRows(env.mac, { dir: join(dataDir, 'cloud'), leadId: () => theLead.id });
    expect(readOrchestratorSync(theLead.id).events.every((e) => e.kind === 'cloud' && !JSON.stringify(e).includes(TITLE))).toBe(true);
    const block = peekSyncDigest(readThread(theLead.id)!).block ?? '';
    const line = block.split('\n').find((l) => l.includes(ws));
    expect(line).toMatch(/started by an assistant/);
    expect(line).toMatch(/turn completed/);
    expect(block).not.toContain(TITLE);
    expect(block).not.toMatch(/Test assistant/);

    // adopt_chat, as a Lead does it: list_cloud_chats gives the owner (no grant id from the fixture), then the compare-and-set.
    const seen = cloudChatOwners(env.mac).find((c) => c.workspaceId === ws && c.chatId === 'main');
    expect(seen?.owner).toMatch(/^connector:/);
    expect(JSON.stringify(cloudChatOwners(env.mac))).not.toContain(TITLE);
    const first = await adoptWithClient(env.mac, { workspaceId: ws, chatId: 'main', expectedOwner: seen!.owner, lead: theLead.id });
    expect(first).toMatchObject({ ok: true, owner: `mac:${env.mac.device.publicKey}/${theLead.id}` });
    // A second Lead that read the owner before the first adopted is stale and refused.
    const stale = await adoptWithClient(env.mac, { workspaceId: ws, chatId: 'main', expectedOwner: seen!.owner, lead: 'another-lead' });
    expect(stale).toMatchObject({ ok: false, reason: 'owner changed' });
    // Another Lead's chat is never taken.
    expect(parseAdoptInput({ workspaceId: ws, chatId: 'main', expectedOwner: first.ok ? first.owner : '', lead: 'x' })).toMatch(/belongs to a Lead/);
    // Assistants cannot adopt: no such tool for them.
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('adopt_chat');
    await c.close();
  }, 60_000);
});
