import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { answerMcpAsk, McpAskWatcher, openMcpAsks, type CloudMcpAsk } from '../../packages/core/src/cloud/client/mcp-asks';

/**
 * The phone's `mcp-write` asks (docs/system/self-hosted-cloud.md §2.6, §4,
 * S3): a cloud workspace's destructive MCP call, held for a person. The same
 * client library as the desktop (core `cloud/client/mcp-asks.ts`): the cards
 * come from the cloud host's journal, and Allow or Deny is signed with this
 * phone's enrolled key (the keychain key, phone-cloud.ts) through
 * `answerCard`. No React Native here, so core's tests run it.
 *
 * The feed fetches the open cards when the phone connects (the session's
 * resume catches up on the journal), then catches up every few seconds while
 * it runs. phone-cloud-asks-view.tsx starts it while the app is in the
 * foreground and stops it in the background.
 */

export type PhoneAskRow = { askId: string; title: string; detail: string | null; meta: string };

/** What one card shows: "Allow `<tool>` on `<server>`?", the arguments, and where it came from. */
export function phoneAskRows(asks: CloudMcpAsk[]): PhoneAskRow[] {
  return asks.map((a) => ({
    askId: a.askId,
    title: a.title,
    detail: a.detail,
    meta: `Cloud workspace ${a.workspace} · ${a.server} · ${a.tool}`,
  }));
}

/** How often the open app catches up on the journal (an Ask waits 10 minutes). */
export const PHONE_ASK_REFRESH_MS = 5000;

export class PhoneAskFeed {
  private client: CloudClient | null = null;
  private asks: CloudMcpAsk[] = [];
  private readonly listeners = new Set<(asks: CloudMcpAsk[]) => void>();
  private readonly watcher: McpAskWatcher;
  private running = false;
  private connecting: Promise<void> | null = null;

  /** `open` connects this phone's session and resumes it (which catches up), or gives null when the phone is not on a cloud host. */
  constructor(
    private readonly open: () => Promise<CloudClient | null>,
    everyMs = PHONE_ASK_REFRESH_MS,
  ) {
    this.watcher = new McpAskWatcher(() => this.client, () => this.refresh(), everyMs);
  }

  current(): CloudMcpAsk[] {
    return this.asks;
  }

  subscribe(listener: (asks: CloudMcpAsk[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Connect (fetching the open cards) and keep catching up. Idempotent. */
  start(): Promise<void> {
    if (this.running) return this.connecting ?? Promise.resolve();
    this.running = true;
    this.connecting = (async () => {
      try {
        this.client = await this.open();
      } catch {
        this.client = null;
      }
      this.connecting = null;
      if (!this.running) return;
      this.refresh();
      this.watcher.start();
    })();
    return this.connecting;
  }

  /** The app went to the background: no more catching up until {@link start}. */
  stop(): void {
    this.running = false;
    this.watcher.stop();
    this.client = null;
  }

  /** Catch up now (a pull to refresh, and tests). */
  async refreshNow(): Promise<void> {
    await this.watcher.tick();
    this.refresh();
  }

  /** The person's Allow or Deny, signed with this phone's key. */
  async answer(askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
    const result = await answerMcpAsk(this.client, askId, decision);
    this.refresh();
    return result;
  }

  private refresh(): void {
    const next = this.running ? openMcpAsks(this.client) : [];
    const same = next.length === this.asks.length && next.every((a, i) => a.askId === this.asks[i]!.askId);
    this.asks = next;
    if (!same) for (const listener of this.listeners) listener(next);
  }
}
