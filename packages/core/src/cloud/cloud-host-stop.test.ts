import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resumeSession } from './client/client-flows.js';
import { approveAsOwner } from './testing/flows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

/**
 * A stopped cloud host writes nothing (host-store.ts `close`). On Fly a
 * restart ends the process; an in-process host (the test stacks, which
 * restart a host on the same volume) kept writing after `stop()` from work
 * still in flight. Its late audit entry, ledger or journal append then landed
 * after the successor had loaded the same files, forking the audit chain, and
 * the Mac correctly raised "Your cloud host’s audit history doesn’t match your
 * copy" (CI flake on #603, check 37's recovery test).
 */
describe('a stopped cloud host', () => {
  let stack: CloudStack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  it('writes nothing after stop, so its successor’s audit chain, ledger and journal stay one chain', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    expect((await mac.continueAudit()).ok).toBe(true);
    const old = stack.host;
    const ledgerSeq = old.ledger.seq;
    const fresh = await stack.startHost({ ownerSecret: null });
    await until(() => fresh.relayMerged, 5000, 'successor merged');
    // Work the old host still had in flight finishes after the successor loaded the volume.
    old.audit('late-from-stopped-host', { n: 1 });
    old.appendLedger('applied', { ids: 'late' });
    old.journal.append('log', { ids: ['late'] });
    old.machines.upsert({ machineId: 'm-late', workspaceId: 'ws_lateLateLate', project: '/a', address: null, tokenHash: 'h', repo: '', branch: '', title: 't', volumeId: null, createdAt: 1, createOpId: null, state: 'stopped', taintMarker: null, lastActivity: null });
    fresh.audit('from-the-successor', { n: 2 });
    const audit = readFileSync(join(stack.dataDir, 'audit.jsonl'), 'utf8');
    expect(audit).not.toContain('late-from-stopped-host');
    expect(audit).toContain('from-the-successor');
    expect(JSON.parse(readFileSync(join(stack.dataDir, 'ledger.json'), 'utf8')).seq).toBe(fresh.ledger.seq);
    expect(fresh.ledger.seq).toBeGreaterThanOrEqual(ledgerSeq);
    expect(readFileSync(join(stack.dataDir, 'journal.jsonl'), 'utf8')).not.toContain('"late"');
    expect(fresh.machines.byWorkspace('ws_lateLateLate')).toBeNull();
    // The Mac's copy continues without a break.
    await resumeSession(mac);
    expect(mac.state.auditBreak).toBeNull();
    expect((await mac.continueAudit()).ok).toBe(true);
    expect(mac.state.audit.some((e) => e.event === 'from-the-successor')).toBe(true);
    mac.close();
  });
});
