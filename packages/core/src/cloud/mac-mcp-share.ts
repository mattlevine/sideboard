import { mcpServerAccessToken, McpOAuthCancelledError, type ConnectMcpServerOptions } from '../integrations/mcp-server-oauth.js';
import { testMcpServer } from '../integrations/mcp-server-test.js';
import { listMcpServers, setMcpServerMacOnly, type McpServerRecord } from '../store/mcp-servers.js';
import { readMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import type { CloudClient } from './client/cloud-client.js';
import { cloudMcpServers, configRevision, hasPendingCloudGrant, mcpCannotMoveReason, prepareCloudMcpGrant } from './mac-mcp.js';
import type { MacPushes } from './mac-pushed.js';
import { mcpUrlMark, readPushed, revokedPushes, setPushed, type PushedEntry } from './mac-pushed-state.js';
import { cloudHostApproved, cloudHostDeployed, readMacCloudState, updateMacCloudState } from './mac-state.js';
import { mcpItemId } from './mcp-item.js';

/**
 * Sharing the person's MCP servers with their cloud, on the owner Mac
 * (docs/system/self-hosted-cloud.md §23, M2): the second sign-in at connect
 * and at approval, what each server's row says, and the one-time notice.
 * What is pushed and when is mac-pushed.ts; taking one back is
 * mac-mcp-unshare.ts.
 */

/**
 * - `shared`: the cloud host has it. `pending`: it goes when the host is reachable.
 * - `signing-in`: the cloud's own sign-in is waiting for the browser.
 * - `not-shared`: needs Share. `mac-only`: never sent; `fixed` when it cannot move at all.
 * - `off`: the server is turned off.
 * `oneSignIn`: the server ends one sign-in when another is made, so only one side has it.
 */
export type McpShare = { state: 'shared' | 'pending' | 'signing-in' | 'not-shared' | 'mac-only' | 'off'; reason?: string; fixed?: boolean; oneSignIn?: boolean };
/** `notice`: the person has not yet been told that servers are shared by default. */
export type McpShareView = { servers: Record<string, McpShare>; notice: boolean };

export const ONE_SIGN_IN = 'This server allows one sign-in at a time.';

const sentence = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}.`;
const find = (id: string) => listMcpServers().find((s) => s.id === id);

const oneSignInIds = (dir: string): string[] => (readMacCloudState(dir).stack?.mcpOneSignIn ?? []) as string[];
function noteOneSignIn(id: string, dir: string): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), mcpOneSignIn: [...new Set([...((s.stack?.mcpOneSignIn ?? []) as string[]), id])] } }), dir);
}

export function ackMcpNotice(dir: string, now = Date.now()): void {
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), mcpNoticeAt: s.stack?.mcpNoticeAt ?? now } }), dir);
}

/** Does the host hold its own sign-in for this server as it is now? */
function hostSignedIn(record: McpServerRecord, entry: PushedEntry | undefined): boolean {
  if (!entry || entry.unshared) return false;
  // Recorded before §23: a server that signs in was only ever first pushed with a sign-in.
  return entry.signedIn === undefined || entry.signedIn === mcpUrlMark(record.url ?? '');
}

/** Must the cloud get its own sign-in before this server works there? */
export function needsHostSignIn(record: McpServerRecord, dir: string): boolean {
  return Boolean(record.oauth) && !hasPendingCloudGrant(record, dir) && !hostSignedIn(record, readPushed(dir)[mcpItemId(record.id)]);
}

type ShareContext = {
  client: () => CloudClient | null;
  dir: () => string;
  pushes: MacPushes;
  /** How a sign-in opens the browser; undefined where there is none (no sign-in can run). */
  signIn: () => ConnectMcpServerOptions | undefined;
  changed: () => void;
};

export class MacMcpShare {
  private readonly signing = new Map<string, { abort: AbortController; done: Promise<boolean> }>();
  private readonly errors = new Map<string, string>();
  /** Sign-ins run one after another: one browser round trip at a time. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly ctx: ShareContext) {}

  view(): McpShareView {
    const dir = this.ctx.dir();
    if (!cloudHostDeployed(dir)) return { servers: {}, notice: false };
    const pushed = readPushed(dir);
    const removed = revokedPushes(this.ctx.client(), pushed);
    const oneSignIn = new Set(oneSignInIds(dir));
    const shareable = new Set(cloudMcpServers(dir).map((s) => s.id));
    const servers: McpShareView['servers'] = {};
    for (const s of listMcpServers()) servers[s.id] = this.rowOf(s, pushed, removed, oneSignIn.has(s.id));
    const told = Boolean(readMacCloudState(dir).stack?.mcpNoticeAt);
    return { servers, notice: cloudHostApproved(dir) && !told && shareable.size > 0 };
  }

  private rowOf(s: McpServerRecord, pushed: Record<string, PushedEntry>, removed: Set<string>, oneSignIn: boolean): McpShare {
    const cannot = mcpCannotMoveReason(s);
    if (cannot) return { state: 'mac-only', fixed: true, reason: sentence(cannot) };
    if (s.macOnly) return { state: 'mac-only' };
    if (!s.enabled) return { state: 'off' };
    if (this.signing.has(s.id)) return { state: 'signing-in' };
    const id = mcpItemId(s.id);
    const entry = pushed[id];
    const flags = oneSignIn ? { oneSignIn: true } : {};
    if (removed.has(id)) return { state: 'not-shared', reason: 'You removed it from your cloud.', ...flags };
    if (needsHostSignIn(s, this.ctx.dir())) {
      const reason = this.errors.get(s.id) ?? (oneSignIn ? ONE_SIGN_IN : 'Your cloud needs its own sign-in.');
      return { state: 'not-shared', reason, ...flags };
    }
    const current = entry && !entry.unshared && entry.revision === `${configRevision(s)}|`;
    return { state: current ? 'shared' : 'pending', ...flags };
  }

  /** Run the cloud's own sign-in and send the server. Resolves true once signed in; a skipped or failed one leaves Share. */
  signIn(serverId: string): Promise<boolean> {
    const running = this.signing.get(serverId);
    if (running) return running.done;
    const abort = new AbortController();
    this.errors.delete(serverId);
    const run = async () => {
      const opts = this.ctx.signIn();
      if (!opts || abort.signal.aborted) return false;
      await prepareCloudMcpGrant(serverId, { ...opts, signal: abort.signal }, this.ctx.dir());
      await this.ctx.pushes.add([mcpItemId(serverId)]);
      await this.checkMacSignIn(serverId);
      return true;
    };
    const done = this.chain
      .then(run)
      .catch((err: unknown) => {
        if (!(err instanceof McpOAuthCancelledError)) this.errors.set(serverId, err instanceof Error ? err.message : String(err));
        return false;
      })
      .finally(() => {
        this.signing.delete(serverId);
        this.ctx.changed();
      });
    this.chain = done;
    this.signing.set(serverId, { abort, done });
    this.ctx.changed();
    return done;
  }

  /** Stop waiting for one server's browser sign-in. */
  skip(serverId: string): void {
    this.signing.get(serverId)?.abort.abort();
  }

  /** "Also in my cloud" for chosen ids: each that needs one signs in first, and a failure stops the add. */
  async prepare(itemIds: string[]): Promise<void> {
    const dir = this.ctx.dir();
    for (const s of cloudMcpServers(dir)) {
      if (!itemIds.includes(mcpItemId(s.id)) || !needsHostSignIn(s, dir)) continue;
      const opts = this.ctx.signIn();
      if (!opts) throw new Error(`${s.name} signs in with OAuth; sign in for your cloud from the desktop app.`);
      await prepareCloudMcpGrant(s.id, opts, dir);
    }
  }

  /** §23.3: at approval, the sign-ins run one after another; any can be skipped. */
  async signInAll(itemIds: string[]): Promise<number> {
    const dir = this.ctx.dir();
    const need = cloudMcpServers(dir).filter((s) => itemIds.includes(mcpItemId(s.id)) && !mcpCannotMoveReason(s) && needsHostSignIn(s, dir));
    const done = await Promise.all(need.map((s) => this.signIn(s.id)));
    return done.filter(Boolean).length;
  }

  /** The Mac's own Connect (or turning a server back on) succeeded: the cloud signs in at once, with no button. */
  async connected(serverId: string): Promise<void> {
    const dir = this.ctx.dir();
    const record = cloudHostApproved(dir) ? cloudMcpServers(dir).find((s) => s.id === serverId) : undefined;
    if (!record?.oauth || mcpCannotMoveReason(record)) return this.ctx.changed();
    // A second sign-in would end the Mac's again: connecting here is the person choosing this Mac.
    if (oneSignInIds(dir).includes(serverId)) await this.ctx.pushes.unshare(mcpItemId(serverId), 'one-sign-in');
    else await this.signIn(serverId);
    this.ctx.changed();
  }

  /** "Share": for one that was skipped, failed, or that the person removed from the cloud. */
  async share(serverId: string): Promise<void> {
    const dir = this.ctx.dir();
    const record = find(serverId);
    if (!record || !cloudHostApproved(dir)) return;
    const id = mcpItemId(serverId);
    const entry = readPushed(dir)[id];
    if (entry && revokedPushes(this.ctx.client(), readPushed(dir)).has(id)) setPushed(id, { ...entry, signedIn: '', unshared: 'again' }, dir);
    if (needsHostSignIn(record, dir)) await this.signIn(serverId);
    else await this.ctx.pushes.add([id]);
    this.ctx.changed();
  }

  /** The This Mac only switch. Stored on this Mac; on removes it from the host and the outbox. */
  async setMacOnly(serverId: string, macOnly: boolean): Promise<void> {
    if (macOnly) this.skip(serverId);
    setMcpServerMacOnly(serverId, macOnly);
    this.ctx.changed();
    // On: the server list's change listener unshares it. Off: a server that signs in needs its sign-in.
    const record = find(serverId);
    if (!macOnly && record && needsHostSignIn(record, this.ctx.dir())) await this.connected(serverId);
  }

  /** A server turned back on: one that was taken out of the cloud signs in again there. */
  async turnedOn(serverId: string): Promise<void> {
    if (readPushed(this.ctx.dir())[mcpItemId(serverId)]?.unshared) await this.connected(serverId);
  }

  ackNotice(): void {
    ackMcpNotice(this.ctx.dir());
    this.ctx.changed();
  }

  /** §23.2: a server may end the first grant when the second is made. Find out now, and say so. */
  private async checkMacSignIn(serverId: string): Promise<void> {
    const record = find(serverId);
    if (record?.oauth?.state !== 'connected') return;
    if (readMcpServerOAuth(record)?.refreshToken) await mcpServerAccessToken(record, { force: true }).catch(() => null);
    else await testMcpServer(serverId).catch(() => undefined);
    const after = find(serverId);
    if (after?.oauth?.state === 'needs-auth' || after?.status?.state === 'needs-auth') noteOneSignIn(serverId, this.ctx.dir());
  }
}
