/**
 * The file mirror (F14): a workspace's working-tree state moved between two
 * copies without touching the real repository. Design:
 * docs/system/self-hosted-cloud.md §25.1.
 */
export { acknowledge, applyIncoming, dismissHeld, undoLastApply } from './apply.js';
export type { ApplyOptions, ApplyResult, ConflictItem, HeldItem, KeptItem } from './apply.js';
export { createBundles, receiveCommits, receiveSnapshot } from './bundle.js';
export type { BundleFile, BundleHeader, ReceiveResult } from './bundle.js';
export { heldReason, isHeldPath } from './held.js';
export { inspectCheckout } from './inspect.js';
export type { Checkout } from './inspect.js';
export { transfer } from './local-transfer.js';
export type { Side, TransferResult } from './local-transfer.js';
export { takeSnapshot } from './snapshot.js';
export type { SnapshotResult, TakeOptions } from './snapshot.js';
export {
  deleteStore,
  destroyAllStores,
  listStoreIds,
  mirrorRoot,
  storeDir,
  sweepStores,
  validStoreId,
} from './store.js';
export { createDebouncer, watchWorkspace } from './watcher.js';
export type { Watching, WatchOptions } from './watcher.js';
export { DEFAULT_LIMITS } from './types.js';
export type { MirrorLimits, MirrorManifest, NamedItem, SnapshotInfo } from './types.js';
