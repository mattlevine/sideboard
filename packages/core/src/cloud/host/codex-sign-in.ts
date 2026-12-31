import { parseCodexAuth, sandboxCodexAuth, tokenExpiry, type CodexAuth } from '../codex-auth.js';
import { loginCodex, logoutCodex, refreshCodexLogin, type CodexCli } from '../codex-cli.js';
import { DEVICE_SIGN_IN_ASK, signInText } from '../sign-in.js';
import type { CloudHost } from './cloud-host.js';
import { raiseCard, resolveCard } from './host-journal-ops.js';
import { askForSignIn, storeSignIn, usableSignIn } from './host-sign-in.js';
import type { VaultItem } from './host-store.js';
import { ledgerTainted } from './host-taint.js';
import type { WorkspaceRow } from './machine-registry.js';
import type { ControlConnection } from './router.js';

/**
 * The cloud host's ChatGPT login (docs/system/self-hosted-cloud.md §22.3, slice
 * SL3). The host is the only holder of the refresh token and the only
 * refresher: one refresh at a time, saved to the vault before any new token is
 * handed out, then written into the running Codex workspaces.
 */

/** A launch never gets a token with less than this left. */
export const CODEX_MIN_LEFT_MS = 60 * 60_000;
const TICK_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;
/** A second rejection within this long of a refresh made for the first one ends the sign-in. */
const SUSPECT_MS = 60 * 60_000;

/** The `auth.json` a workspace gets for this vault item; null when it cannot be read. */
export function codexLaunchValue(item: VaultItem): string | null {
  const auth = parseCodexAuth(item.value);
  return auth ? sandboxCodexAuth(auth) : null;
}

export class CodexSignIns {
  cli: CodexCli = {};
  private refreshing: Promise<void> | null = null;
  private retryAt = 0;
  private device: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Machines a Codex launch went to, beyond those whose workspace says it runs Codex. */
  private readonly given = new Set<string>();
  private readonly jobs = new Set<Promise<unknown>>();

  constructor(private readonly host: CloudHost) {}

  start(): void {
    if (this.timer) return;
    // A code from before a restart has nobody waiting for it.
    if (!this.host.locked) resolveCard(this.host, DEVICE_SIGN_IN_ASK, 'expired');
    this.timer = setInterval(() => void this.ensureFresh(), TICK_MS);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.device?.abort();
  }

  /** Resolves when no refresh, sign-out or device sign-in is running (tests). */
  async settled(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs]);
  }

  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.catch(() => undefined).finally(() => this.jobs.delete(job));
    return job;
  }

  private revoked(): ReadonlySet<string> {
    return new Set(this.host.state.revoked);
  }

  private item(): VaultItem | null {
    return this.host.locked ? null : usableSignIn(this.host.store.vault().items, 'codex', this.revoked());
  }

  private save(id: string, patch: Partial<VaultItem>): void {
    const vault = this.host.store.vault();
    this.host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) });
  }

  /** Past half its life, or nearly over. */
  private due(item: VaultItem, auth: CodexAuth): boolean {
    const now = this.host.now();
    const made = item.refreshedAt ?? item.version;
    const ends = tokenExpiry(auth.tokens.access_token);
    if (ends === null) return now - made >= 24 * 60 * 60_000;
    return now >= made + (ends - made) / 2 || ends - now < CODEX_MIN_LEFT_MS;
  }

  /** True when the stored token has too little left for a turn. */
  tooOld(): boolean {
    const item = this.item();
    const auth = item && parseCodexAuth(item.value);
    const ends = auth ? tokenExpiry(auth.tokens.access_token) : null;
    return ends !== null && ends - this.host.now() < CODEX_MIN_LEFT_MS;
  }

  /**
   * Refresh if it is time. One refresh at a time: a second caller waits for the first.
   * `tell`: a refusal asks the person to sign in again; a trial run's does not.
   */
  ensureFresh(force = false, tell = true): Promise<void> {
    this.refreshing ??= this.track(this.refresh(force, tell).finally(() => (this.refreshing = null)));
    return this.refreshing;
  }

  private async refresh(force: boolean, tell: boolean): Promise<void> {
    if (this.host.hold) return;
    const before = this.item();
    const auth = before && parseCodexAuth(before.value);
    if (!before || !auth) return;
    if (!force && (!this.due(before, auth) || this.host.now() < this.retryAt)) return;
    const result = await refreshCodexLogin(this.cli, auth);
    const item = this.item();
    if (!item || item.version !== before.version || item.value !== before.value) {
      // Revoked, locked or replaced while Codex ran: the renewed login is nobody's.
      if (result.kind === 'refreshed') await this.signOut(result.auth);
      return;
    }
    if (result.kind === 'refreshed') {
      this.retryAt = 0;
      // Saved first: the old refresh token is spent, so a restart must find the new one.
      this.save(item.id, { value: JSON.stringify(result.auth), refreshedAt: this.host.now(), generation: (item.generation ?? 0) + 1, suspectAt: undefined });
      this.host.audit('sign-in-refreshed', { service: 'codex', version: item.version });
      this.push(sandboxCodexAuth(result.auth));
    } else if (result.kind === 'rejected') {
      this.reject(item, tell);
    } else {
      this.retryAt = this.host.now() + RETRY_MS;
      this.host.audit('sign-in-refresh-failed', { service: 'codex', version: item.version });
    }
  }

  private reject(item: VaultItem, tell: boolean): void {
    this.save(item.id, { rejectedAt: this.host.now() });
    this.host.audit('sign-in-rejected', { service: 'codex', version: item.version });
    this.push(null);
    if (tell) askForSignIn(this.host, 'codex', 'rejected');
  }

  /**
   * A workspace says OpenAI refused the token its launch carried. The host asks
   * Codex for a new one; only when that fails, or the new one is refused too, is
   * the person asked to sign in again.
   */
  async rejected(launch: { version: number; generation: number }, tell = true): Promise<void> {
    const item = this.item();
    if (!item || item.version !== launch.version) return;
    if ((item.generation ?? 0) !== launch.generation) return this.push(codexLaunchValue(item));
    if (item.suspectAt !== undefined && this.host.now() - item.suspectAt < SUSPECT_MS) return this.reject(item, tell);
    await this.ensureFresh(true, tell);
    const after = this.item();
    if (after && after.version === launch.version && (after.generation ?? 0) > launch.generation) this.save(after.id, { suspectAt: this.host.now() });
  }

  gave(machineId: string): void {
    this.given.add(machineId);
  }

  /** Write (or, with null, delete) the login's file in every connected Codex workspace. */
  push(auth: string | null): void {
    for (const row of this.host.machines.all()) {
      const conn = row.machineId ? this.host.router.control(row.machineId) : null;
      if (conn) this.tell(row, conn, auth);
    }
  }

  /** A workspace that connects again (a suspended one kept its memory) holds what the vault holds now, or nothing. */
  welcome(conn: ControlConnection): void {
    const row = this.host.machines.byMachine(conn.machine.machineId);
    const item = this.item();
    if (row) this.tell(row, conn, item ? codexLaunchValue(item) : null);
  }

  private tell(row: WorkspaceRow, conn: ControlConnection, auth: string | null): void {
    if (row.harness !== 'codex' && !(row.machineId && this.given.has(row.machineId))) return;
    // §7: a token only goes where a launch has already put credentials; removing one goes anywhere.
    if (auth !== null && !ledgerTainted(this.host, row)) return;
    conn.send({ type: 'sign-in-file', auth });
  }

  private async signOut(auth: CodexAuth): Promise<void> {
    const ok = await logoutCodex(this.cli, auth).catch(() => false);
    this.host.audit(ok ? 'sign-in-signed-out' : 'sign-in-sign-out-failed', { service: 'codex' });
  }

  /** The login is gone from the vault (revoked or replaced): take it out of the workspaces and end it at OpenAI. */
  drop(item: VaultItem, replacement: string | null = null): void {
    this.push(replacement);
    const auth = parseCodexAuth(item.value);
    if (auth) void this.track(this.signOut(auth));
  }

  /** The device-code sign-in (the fallback for §24.2's browser one). The code goes to the person as a card. */
  startDeviceLogin(): void {
    this.device?.abort();
    const mine = new AbortController();
    this.device = mine;
    resolveCard(this.host, DEVICE_SIGN_IN_ASK, 'replaced');
    void this.track(
      loginCodex(this.cli, {
        mode: 'device',
        signal: mine.signal,
        onCode: (url, code) => {
          if (this.device !== mine || this.host.locked) return;
          raiseCard(this.host, { askId: DEVICE_SIGN_IN_ASK, kind: 'sign-in', fields: { service: 'codex', reason: 'device', url, code }, display: signInText('codex', 'device') });
        },
        use: async (auth) => {
          if (mine.signal.aborted || this.host.locked) return false;
          storeSignIn(this.host, 'codex', JSON.stringify(auth), this.host.store.vault().receipts ?? {});
          return true;
        },
      }).then((result) => {
        if (this.device !== mine) return;
        this.device = null;
        if (this.host.locked) return;
        resolveCard(this.host, DEVICE_SIGN_IN_ASK, result.ok ? 'signed-in' : 'failed');
        if (!result.ok) this.host.audit('sign-in-device-failed', { service: 'codex', reason: result.reason, ...('signedOut' in result ? { signedOut: result.signedOut } : {}) });
      }),
    );
  }
}

const all = new WeakMap<CloudHost, CodexSignIns>();

export function codexSignIns(host: CloudHost): CodexSignIns {
  const found = all.get(host) ?? new CodexSignIns(host);
  all.set(host, found);
  return found;
}
