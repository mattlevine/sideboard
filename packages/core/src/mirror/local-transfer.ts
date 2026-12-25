import { join } from 'node:path';
import { acknowledge, applyIncoming, type ApplyOptions, type ApplyResult } from './apply.js';
import type { GitCtx } from './git.js';
import { createBundles, receiveSnapshot, type BundleFile, type ReceiveResult } from './bundle.js';
import { inspectCheckout } from './inspect.js';
import { takeSnapshot, type SnapshotResult } from './snapshot.js';
import { readRef, REFS } from './store.js';

/**
 * One transfer between two checkouts on this machine, the whole way: snapshot,
 * bundles, receive, apply, acknowledge. It is what the host will do over the
 * wire (F12), and what the tests and a local check run, so two directories
 * and no cloud are enough.
 */

export interface Side {
  checkout: string;
  storePath: string;
}

export type TransferResult =
  | { ok: true; bundle: BundleFile; received: Extract<ReceiveResult, { ok: true }>; applied: ApplyResult }
  | { ok: false; step: 'snapshot' | 'receive'; snapshot?: SnapshotResult; received?: ReceiveResult };

export async function transfer(
  from: Side,
  to: Side,
  outDir: string,
  opts: Pick<ApplyOptions, 'peer' | 'turnRunning' | 'allowHeld' | 'hold' | 'limits' | 'prefer'> & { fullCommits?: boolean } = {},
): Promise<TransferResult> {
  const sender = await inspectCheckout(from.checkout);
  const snap = await takeSnapshot(sender, { storePath: from.storePath, limits: opts.limits });
  if (!snap.ok) return { ok: false, step: 'snapshot', snapshot: snap };
  const sendStore: GitCtx = { gitDir: from.storePath };
  let fuller = opts.fullCommits === true;
  let acked: string | null = await readRef(sendStore, REFS.base);
  // The receiver may lack what a thin bundle leans on (its store was deleted, a branch was force-pushed): send a fuller one.
  for (let attempt = 0; ; attempt++) {
    const bundle = await createBundles(sender, snap.snapshot, { storePath: from.storePath, outDir: join(outDir), acked, fullCommits: fuller });
    const receiver = await inspectCheckout(to.checkout);
    const received = await receiveSnapshot(receiver, { storePath: to.storePath, bundlePath: bundle.snapshotBundle, header: bundle.header });
    if (!received.ok) {
      if (received.reason === 'missing-prerequisite' && acked && attempt < 2) {
        acked = null;
        continue;
      }
      return { ok: false, step: 'receive', received };
    }
    const applied = await applyIncoming(to.checkout, { storePath: to.storePath, commitBundle: bundle.commitBundle, ...opts });
    if (applied.status === 'needs-commits' && !fuller && attempt < 2) {
      fuller = true;
      continue;
    }
    if ((applied.status === 'applied' || applied.status === 'up-to-date') && applied.ack) await acknowledge(from.storePath, applied.ack, applied.kept, applied.headKept);
    return { ok: true, bundle, received, applied };
  }
}
