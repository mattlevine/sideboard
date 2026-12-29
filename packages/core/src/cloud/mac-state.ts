import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, mkdirSync as mkdirLock, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { macCloudDir } from '../store/paths.js';
import { readSecureJson, writeSecureJson } from '../store/secure-file.js';
import type { SigningKeyPair } from './keys.js';
import { emptyClientState, type CloudClientState, type CloudClientStore } from './client/client-state.js';
import type { LogEntry } from './revocation-log.js';

/**
 * The Mac's cloud state (docs/system/self-hosted-cloud.md §2.3, §9.2):
 * `~/.sideboard/cloud/state.json`, mode 0600. The CLI writes what `deploy`
 * learned (relay device, the identity key read through Fly exec, the one-time
 * owner secret); the desktop, in its client role, writes the owner commit and
 * keeps the client copy of the log, ledger head and audit log.
 *
 * The Mac's own cloud signing key is not in this file: it is in
 * `client-key.json`, encrypted with the desktop vault key where there is one.
 *
 * The local channel between `deploy` and the desktop is this file. No relay.
 */

export type OwnerSecretState = 'set' | 'consumed';

export type MacCloudState = {
  v: 1;
  name?: string;
  /** `enrollExpiresAt`: until then the host may still spend its enrollment token, so `deploy` must not renew it. */
  relay?: { deviceId: string; relayUrl: string; origin: string; enrollExpiresAt?: number };
  /** The cloud host's identity key, read by `deploy` / `status` through Fly exec. */
  execKey?: string;
  /** Present only between `deploy` and the owner commit. */
  ownerSecret?: string;
  ownerSecretState?: OwnerSecretState;
  /** The commit point: this Mac's owner-bound entry and when the relay acknowledged it. */
  ownerBound?: { entryId: string; relayAckAt: number };
  /**
   * When the desktop finished the whole approval (bind, attest, the one push).
   * The CLI restarts the host to drop the secret only after this, so it never
   * cuts the approval short; or, if the desktop died mid-way, a while after the commit.
   */
  approvedAt?: number;
  /** The app data folder that approved cloud automations: only it pauses or removes the host's copies (F17). */
  automationsHome?: string;
  /** Resource ids, release, digests: written by the CLI (S1c). */
  stack?: Record<string, unknown>;
  client: Omit<CloudClientState, 'device'>;
};

export { macCloudDir };

/** `deploy` left a cloud host here (and `destroy` has not cleared it): the approval sheet can offer things to it. */
export function cloudHostDeployed(dir = macCloudDir()): boolean {
  return Boolean(readMacCloudState(dir).relay?.deviceId);
}

/**
 * This Mac approved its cloud host. Creating, polling, archive copies and
 * answering cloud questions all hang off this, so a Mac with no host does none
 * of them.
 */
export function cloudHostApproved(dir = macCloudDir()): boolean {
  return Boolean(readMacCloudState(dir).ownerBound);
}

export function macCloudStatePath(dir = macCloudDir()): string {
  return join(dir, 'state.json');
}

function emptyMacState(): MacCloudState {
  const { device: _device, ...client } = emptyClientState();
  return { v: 1, client };
}

export function readMacCloudState(dir = macCloudDir()): MacCloudState {
  const path = macCloudStatePath(dir);
  if (!existsSync(path)) return emptyMacState();
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<MacCloudState>;
  const base = emptyMacState();
  return { ...base, ...parsed, v: 1, client: { ...base.client, ...(parsed.client ?? {}) } };
}

function writeMacCloudState(state: MacCloudState, dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = macCloudStatePath(dir);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Read-modify-write under a directory lock, so the CLI and the desktop never
 * drop each other's fields.
 */
export function updateMacCloudState(fn: (state: MacCloudState) => MacCloudState | void, dir = macCloudDir()): MacCloudState {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, 'state.lock');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirLock(lock);
      break;
    } catch {
      if (Date.now() > deadline) {
        // A crashed writer left the lock; take it over.
        try {
          rmdirSync(lock);
        } catch {
          // ignore
        }
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const current = readMacCloudState(dir);
    const next = fn(current) ?? current;
    writeMacCloudState(next, dir);
    return next;
  } finally {
    rmdirSync(lock);
  }
}

/** The desktop's onCommitted: record the commit before anything else happens. */
export function recordOwnerCommit(entry: LogEntry, relayAckAt: number, dir = macCloudDir()): MacCloudState {
  return updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: entry.id, relayAckAt } }), dir);
}

/**
 * The CLI, after the commit: drop the Mac's copy of the owner secret. It runs
 * `fly secrets unset` right after. Refuses before the commit point.
 */
export function consumeOwnerSecret(dir = macCloudDir()): MacCloudState {
  return updateMacCloudState((s) => {
    if (!s.ownerBound) throw new Error('The owner binding is not committed yet; keep the owner secret.');
    const { ownerSecret: _drop, ...rest } = s;
    return { ...rest, ownerSecretState: 'consumed' };
  }, dir);
}

/** The client store the desktop uses for its cloud client role. */
export class MacClientStore implements CloudClientStore {
  constructor(private readonly dir = macCloudDir()) {}

  private keyPath(): string {
    return join(this.dir, 'client-key.json');
  }

  /** §18.3: the outbox survives a quit or a crash in its own file, references and non-secret payloads only. */
  private outboxPath(): string {
    return join(this.dir, 'outbox.json');
  }

  load(): CloudClientState {
    const state = readMacCloudState(this.dir);
    const device = readSecureJson<SigningKeyPair>(this.keyPath());
    const outbox = existsSync(this.outboxPath()) ? (JSON.parse(readFileSync(this.outboxPath(), 'utf8')) as Pick<CloudClientState, 'ops' | 'opsDone'>) : null;
    return {
      ...emptyClientState(),
      ...state.client,
      ...(outbox ? { ops: outbox.ops ?? [], opsDone: outbox.opsDone ?? [] } : {}),
      device: device ?? null,
      pinnedHostKey: state.client.pinnedHostKey ?? null,
    };
  }

  save(next: CloudClientState): void {
    const { device, ops, opsDone, ...client } = next;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (device && !existsSync(this.keyPath())) writeSecureJson(this.keyPath(), device);
    const tmp = `${this.outboxPath()}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ v: 1, ops, opsDone })}\n`, { mode: 0o600 });
    renameSync(tmp, this.outboxPath());
    updateMacCloudState((s) => ({ ...s, client: client as MacCloudState['client'] }), this.dir);
  }
}
