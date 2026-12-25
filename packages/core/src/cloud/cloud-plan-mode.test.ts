import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MacCloudAgent } from './mac-agent.js';
import { updateMacCloudState } from './mac-state.js';
import { KNOWN_LOG_KINDS } from './revocation-log.js';
import { defaultStackConfig, writeStackConfig } from './stack-config.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { startPool } from './testing/pool-stack.js';

// F2: a Plan-mode create reaches the workspace's first turn in Plan mode, or is not made at all.
describe('Where: Cloud with Plan on', { timeout: 60_000 }, () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  let pool: Awaited<ReturnType<typeof startPool>> | null = null;
  const dirs: string[] = [];
  afterEach(async () => {
    agent?.stop();
    await pool?.close();
    await stack?.close();
    dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }));
    agent = null;
    pool = null;
    stack = null;
  });

  async function mac(st: CloudStack): Promise<MacCloudAgent> {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-plan-'));
    dirs.push(dir);
    writeStackConfig(defaultStackConfig({ name: 'trial', release: '0.1.391', org: 'o', spritesOrg: 'so' }), dir);
    updateMacCloudState((m) => ({ ...m, relay: { deviceId: st.deviceId, relayUrl: st.relayUrl, origin: st.origin }, execKey: st.execKey(), ownerSecret: st.ownerSecret, ownerSecretState: 'set' }), dir);
    agent = new MacCloudAgent({ relayUrl: st.relayUrl, accountToken: st.macToken, dir });
    await agent.start();
    await until(() => agent!.status().view.kind === 'approve', 5000, 'approve view');
    expect(await agent.approve([])).toMatchObject({ ok: true });
    return agent;
  }
  const spec = { project: '/repo', repo: 'o/r', branch: 'main', title: 'T', harness: 'codex' as const };

  it('is the first turn’s mode, and the chat’s row says so', async () => {
    stack = await startCloudStack();
    pool = await startPool(stack);
    const a = await mac(stack);
    expect(await a.createWorkspace(spec, { prompt: 'plan it', planMode: true })).toMatchObject({ ok: true });
    const chat = () => a.cloudRows().flatMap((r) => Object.values(r.chats))[0];
    await until(() => Boolean(chat()?.turn), 30_000, 'the first turn in the Mac’s rows');
    expect(chat()).toMatchObject({ chatId: 'main', planMode: true });
  });

  it('is refused by a cloud host from before it, which would drop it and let the agent act', async () => {
    stack = await startCloudStack();
    await stack.startHost({ features: { proto: 1, journal: 1, logKinds: [...KNOWN_LOG_KINDS], connector: true } });
    const a = await mac(stack);
    expect(await a.createWorkspace(spec, { prompt: 'plan it', planMode: true })).toEqual({ ok: false, reason: 'Update Sideboard on this device and your cloud host to create in Plan mode.' });
  });
});
