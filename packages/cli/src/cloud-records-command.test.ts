import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';
import { nextAuditEntry } from '../../core/src/cloud/audit-log.js';
import { generateSigningKeyPair } from '../../core/src/cloud/keys.js';
import { registerCloudCommand, type CloudCliIo } from './cloud-command.js';

const dir = mkdtempSync(join(tmpdir(), 'cloud-records-cli-'));
afterEach(() => {
  process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

/** Anything the command reached for beyond the folder would throw. */
function refuse(): never {
  throw new Error('cloud records reads local files only');
}

async function run(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CloudCliIo = {
    dir,
    flyToken: refuse,
    relay: refuse,
    fly: refuse,
    hostBundle: refuse,
    workspaceBundle: refuse,
    wireguardList: refuse,
    isTTY: () => false,
    ask: refuse,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  const program = new Command().exitOverride();
  registerCloudCommand(program, io);
  process.exitCode = 0;
  await program.parseAsync(['node', 'sideboard', 'cloud', 'records', ...args]);
  const exitCode = Number(process.exitCode ?? 0);
  process.exitCode = 0;
  return { out: out.join('\n'), err: err.join('\n'), exitCode };
}

describe('sideboard cloud records', () => {
  it('prints JSON without a terminal or a provider sign-in, and exits 2 unless the copy is current', async () => {
    const none = await run([]);
    expect([none.exitCode, JSON.parse(none.out).status]).toEqual([2, 'missing']);

    const first = nextAuditEntry(null, 'boot', {}, Date.now());
    const second = nextAuditEntry(first, 'ready', {}, Date.now());
    const host = generateSigningKeyPair().publicKey;
    const client = { pinnedHostKey: host, auditHost: host, audit: [first, second], auditTip: { seq: 2, hash: second.hash }, auditSyncedAt: Date.now() - 3_600_000 };
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ v: 1, client }));
    const ok = await run(['--since', '1']);
    expect([ok.exitCode, ok.err, JSON.parse(ok.out).entries.map((e: { event: string }) => e.event)]).toEqual([0, '', ['ready']]);
    const old = await run(['--max-age', '0.5']);
    expect([old.exitCode, JSON.parse(old.out).status]).toEqual([2, 'stale']);
  });

  it('refuses a --since or --max-age that is not a number', async () => {
    for (const args of [['--since', 'yesterday'], ['--max-age', '0']]) {
      const r = await run(args);
      expect([r.exitCode, r.out]).toEqual([1, '']);
      expect(r.err).toMatch(/takes/);
    }
  });
});
