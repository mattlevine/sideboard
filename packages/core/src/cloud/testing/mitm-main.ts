import { writeFileSync } from 'node:fs';
import { writeHeapSnapshot } from 'node:v8';
import { MitmRelay } from './mitm-relay.js';

/**
 * Standalone MITM relay process (scripts/cloud-sec/mitm-relay.mjs bundles and
 * runs this). A separate process, so its capture, log and heap snapshot hold
 * only what passed through it.
 *
 *   --upstream ws://127.0.0.1:8787/remote  --port 0  [--impersonate]
 *   --out <dir>   on SIGUSR2: <dir>/capture.jsonl and <dir>/heap.heapsnapshot
 *
 * Prints one JSON line on start: { url, impersonatedKey }.
 */
const args = process.argv.slice(2);
const arg = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const upstream = arg('--upstream');
if (!upstream) {
  console.error('--upstream is required');
  process.exit(2);
}
const out = arg('--out') ?? '.';
const mitm = new MitmRelay(upstream);
const key = args.includes('--impersonate') ? mitm.impersonateHost() : null;
const url = await mitm.start(Number(arg('--port') ?? 0));
console.log(JSON.stringify({ url, impersonatedKey: key?.publicKey ?? null }));
process.on('SIGUSR2', () => {
  writeFileSync(`${out}/capture.jsonl`, mitm.capture.map((r) => JSON.stringify(r)).join('\n'));
  writeHeapSnapshot(`${out}/heap.heapsnapshot`);
  console.log(JSON.stringify({ dumped: true }));
});
process.on('SIGTERM', () => {
  void mitm.close().then(() => process.exit(0));
});
