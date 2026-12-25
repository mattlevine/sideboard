/**
 * Boots a cloud host on a data directory, runs its chain check and reads one
 * audit page, then prints what it cost (cloud-audit-boot.test.ts runs it under
 * a small heap). It never connects to a relay.
 */
import { CloudHost } from '../host/cloud-host.js';
import { corruptAuditSeqs } from '../host/host-audit-ops.js';
import { CloudHostStore } from '../host/host-store.js';

const [dir, key] = process.argv.slice(2);
const started = Date.now();
const host = new CloudHost({ store: new CloudHostStore(dir!, Buffer.from(key!, 'hex')), relayUrl: 'ws://127.0.0.1:1', deviceId: 'cloud-boot-test' });
const bootMs = Date.now() - started;
const checked = host.store.auditLog.check(corruptAuditSeqs);
const page = host.store.auditLog.after(0, 500);
// What each audit request from a device repeats: unchanged segments are not read again.
const again = Date.now();
host.store.auditLog.check(corruptAuditSeqs);
const recheckMs = Date.now() - again;
const out = {
  bootMs,
  recheckMs,
  head: host.auditHead!.seq,
  firstHeld: page[0]!.seq,
  corrupt: checked.bad.length,
  dropped: host.store.auditLog.dropped()?.records ?? 0,
  maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
};
host.stop();
process.stdout.write(`${JSON.stringify(out)}\n`);
process.exit(0);
