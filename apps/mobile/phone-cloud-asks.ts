import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { replayOutbox } from '../../packages/core/src/cloud/client/client-outbox';
import { phoneReplayDue } from './phone-cloud-chat';
import { answerMcpAsk, McpAskWatcher, openMcpAsks, openNotices, type CloudMcpAsk } from '../../packages/core/src/cloud/client/mcp-asks';
import { PhoneAutomationAlerts } from './phone-cloud-automations';
import { dismissedAlertStore, dismissKey, phoneNoticeAlerts, type DismissedAlerts, type PhoneCloudAlert } from './phone-cloud-alerts';
import { openSignInAsks } from '../../packages/core/src/cloud/client/sign-in';
import { answerWorkspaceAsk } from '../../packages/core/src/cloud/client/client-flows';
import { cloudTurnAsks, type CloudTurnAsk } from '../../packages/core/src/cloud/client/turn-asks';
import { cloudUnsent, dropGivenUpSends, type CloudUnsentItem } from '../../packages/core/src/cloud/client/unsent';
import type { TurnAnswer } from '../../packages/core/src/cloud/turn-ask';
import type { CloudSignInAsk } from '../../packages/core/src/cloud/sign-in';
import { answerConsent, answerWriteAsk, openConsentAsks, openWriteAsks, type CloudConsentAsk, type CloudWriteAsk } from '../../packages/core/src/cloud/client/assistants';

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

export type PhoneAskRow = { askId: string; title: string; detail: string | null; meta: string; approveLabel?: string };

/** What one card shows: "Allow `<tool>` on `<server>`?", the arguments, and where it came from. */
export function phoneAskRows(asks: CloudMcpAsk[]): PhoneAskRow[] {
  return asks.map((a) => ({
    askId: a.askId,
    title: a.title,
    detail: a.detail,
    meta: a.merge ? `Cloud workspace ${a.workspace} · asks to merge` : `Cloud workspace ${a.workspace} · ${a.server} · ${a.tool}`,
    ...(a.merge ? { approveLabel: 'Approve merge' } : {}),
  }));
}

/** Under the Needs you card of an answer the workspace has not taken. */
export const ANSWER_WAITING = 'Not sent yet. It goes when the workspace is reachable.';

/** How often the open app catches up on the journal (an Ask waits 10 minutes). */
export const PHONE_ASK_REFRESH_MS = 5000;

/** Retrying a connect that failed (or a phone not on a cloud host yet): 2 s, doubling, at most a minute apart. */
export const PHONE_ASK_RETRY = { firstMs: 2000, maxMs: 60_000 };

/** The wait before retry number `attempt` (0-based), bounded by `maxMs`. */
export function phoneAskRetryMs(attempt: number, retry = PHONE_ASK_RETRY): number {
  return Math.min(retry.maxMs, retry.firstMs * 2 ** Math.min(attempt, 20));
}

/** S3b: an assistant's consent (pick the browser's code among three) and its merge or archive requests. */
export type PhoneAssistantAsks = { consents: CloudConsentAsk[]; writes: CloudWriteAsk[] };

export class PhoneAskFeed {
  private client: CloudClient | null = null;
  private asks: CloudMcpAsk[] = [];
  private assistantAsks: PhoneAssistantAsks = { consents: [], writes: [] };
  private signInAsks: CloudSignInAsk[] = [];
  private turnAsks: CloudTurnAsk[] = [];
  private unsentItems: CloudUnsentItem[] = [];
  private alertItems: PhoneCloudAlert[] = [];
  private readonly automations = new PhoneAutomationAlerts();
  private readonly listeners = new Set<(asks: CloudMcpAsk[]) => void>();
  private readonly watcher: McpAskWatcher;
  private running = false;
  private connecting: Promise<void> | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private resendTimer: ReturnType<typeof setInterval> | null = null;

  /** `open` connects this phone's session and resumes it (which catches up), or gives null when the phone is not on a cloud host. */
  constructor(
    private readonly open: () => Promise<CloudClient | null>,
    private readonly everyMs = PHONE_ASK_REFRESH_MS,
    private readonly retry = PHONE_ASK_RETRY,
    private readonly dismissed: DismissedAlerts = dismissedAlertStore(),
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

  /**
   * Connect (fetching the open cards) and keep catching up. Idempotent. A
   * connect that fails, or finds this phone not on a cloud host yet, is tried
   * again with bounded backoff while the feed runs.
   */
  start(): Promise<void> {
    if (this.running) return this.connecting ?? Promise.resolve();
    this.running = true;
    this.attempt = 0;
    return this.connect();
  }

  /** Connect again now. */
  restart(): Promise<void> {
    this.stop();
    return this.start();
  }

  /**
   * This phone was just added to its cloud host: connect again now, but only
   * if the feed is running (the app in the foreground). A reply that lands
   * while the app is in the background starts nothing; coming back does.
   */
  restartIfRunning(): Promise<void> {
    return this.running ? this.restart() : Promise.resolve();
  }

  private connect(): Promise<void> {
    this.connecting = (async () => {
      try {
        // What was dismissed first, so a dismissed notice never flashes up.
        await this.dismissed.load();
        this.client = await this.open();
      } catch {
        this.client = null;
      }
      this.connecting = null;
      if (!this.running) return;
      this.refresh();
      if (!this.client) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (this.running) void this.connect();
        }, phoneAskRetryMs(this.attempt++, this.retry));
        return;
      }
      this.attempt = 0;
      this.watcher.start();
      void this.refreshAutomations();
      this.resendTimer ??= setInterval(() => void Promise.all([this.resend(), this.refreshAutomations()]), this.everyMs);
    })();
    return this.connecting;
  }

  /** The app went to the background: no more catching up, or retrying, until {@link start}. */
  stop(): void {
    this.running = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.resendTimer) clearInterval(this.resendTimer);
    this.resendTimer = null;
    this.watcher.stop();
    this.client = null;
  }

  /** Is it connected to the cloud host (tests)? */
  get connected(): boolean {
    return this.client !== null;
  }

  /** Catch up now (a pull to refresh, and tests). */
  async refreshNow(): Promise<void> {
    await this.watcher.tick();
    await this.automations.fetch(this.client);
    this.refresh();
  }

  /** Automation alerts are not in the journal: asked of the host beside it. */
  private async refreshAutomations(): Promise<void> {
    if (!(await this.automations.fetch(this.client))) return;
    // Only the alerts are read again: a catch-up may be half applied, and the rest is the watcher's to read.
    const alerts = this.alertsOf(phoneNoticeAlerts(this.running ? openNotices(this.client) : []));
    if (JSON.stringify(alerts) === JSON.stringify(this.alertItems)) return;
    this.alertItems = alerts;
    this.asks = [...this.asks];
    for (const listener of this.listeners) listener(this.asks);
  }

  private alertsOf(notices: PhoneCloudAlert[]): PhoneCloudAlert[] {
    return [
      ...(this.running ? this.automations.cards(this.client, () => this.refreshNow()) : []),
      ...notices.filter((a) => !this.dismissed.has(dismissKey(a))),
    ];
  }

  /** S3b's cards waiting on this phone. */
  assistants(): PhoneAssistantAsks {
    return this.assistantAsks;
  }

  /** SL2: the sign-ins the cloud host asks for. The person signs in on the Mac; this phone only says so. */
  signIns(): CloudSignInAsk[] {
    return this.signInAsks;
  }

  /** C12: what cloud turns ask, and what another device just answered. */
  turns(): CloudTurnAsk[] {
    return this.turnAsks;
  }

  /** C11: first messages that were never delivered. */
  unsent(): CloudUnsentItem[] {
    return this.unsentItems;
  }

  /** The host's automation alerts, and its notices this phone has not dismissed. */
  alerts(): PhoneCloudAlert[] {
    return this.alertItems;
  }

  /** Hide one on this phone. The host keeps it. */
  dismissAlert(id: string): void {
    const alert = this.alertItems.find((a) => a.id === id);
    if (!alert) return;
    this.dismissed.add(dismissKey(alert));
    this.alertItems = this.alertItems.filter((a) => a.id !== id);
    // A new array, so a screen holding the last one draws again.
    this.asks = [...this.asks];
    for (const listener of this.listeners) listener(this.asks);
  }

  /** The person's answer to a turn, signed with this phone's key. It wakes a stopped workspace. */
  async answerTurn(ask: CloudTurnAsk, answer: string | TurnAnswer): Promise<{ ok: boolean; message: string }> {
    const client = this.client;
    if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
    try {
      const done = await answerWorkspaceAsk(client, ask.workspaceId, ask.chatId, ask.ask.askId, answer);
      if (done.view === 'applied') return { ok: true, message: 'Sent.' };
      if (done.view === 'queued' || done.view === 'sending') return { ok: false, message: ANSWER_WAITING };
      return { ok: false, message: `Not sent: ${done.reason ?? done.view}.` };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      // The row says so only once the journal is caught up.
      void this.refreshNow();
    }
  }

  /** A card with its buttons off must not wait for the app to be reopened: what is due is sent again. */
  private async resend(): Promise<void> {
    const client = this.client;
    if (!client?.role || client.hold || ![...this.turnAsks, ...this.unsentItems].some((t) => t.waiting) || !phoneReplayDue(client.state)) return;
    dropGivenUpSends(client);
    await replayOutbox(client).catch(() => undefined);
    await this.refreshNow();
  }

  /** Allow needs the code the person picked to be the browser's; a wrong pick signs nothing. */
  async answerConsent(askId: string, decision: 'allow' | 'deny', code: string | null): Promise<{ ok: boolean; message: string }> {
    const result = await answerConsent(this.client, askId, decision, code);
    this.refresh();
    return result;
  }

  async answerWrite(askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
    const result = await answerWriteAsk(this.client, askId, decision);
    this.refresh();
    return result;
  }

  /** The person's Allow or Deny, signed with this phone's key. */
  async answer(askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
    const result = await answerMcpAsk(this.client, askId, decision);
    this.refresh();
    return result;
  }

  private refresh(): void {
    const next = this.running ? openMcpAsks(this.client) : [];
    const assistants = this.running ? { consents: openConsentAsks(this.client), writes: openWriteAsks(this.client) } : { consents: [], writes: [] };
    const signIns = this.running ? openSignInAsks(this.client) : [];
    const turns = this.running ? cloudTurnAsks(this.client) : [];
    const unsent = this.running ? cloudUnsent(this.client) : [];
    const open = phoneNoticeAlerts(this.running ? openNotices(this.client) : []);
    // Only a host this phone is caught up with can say a notice is gone.
    if (this.running && this.client?.role && !this.client.hold) this.dismissed.keep(new Set(open.map(dismissKey)));
    const alerts = this.alertsOf(open);
    const unsentKey = (a: CloudUnsentItem[]) => a.map((u) => `${u.opId}:${u.waiting}`).join(',');
    const turnKey = (a: CloudTurnAsk[]) => a.map((t) => `${t.ask.askId}:${t.ask.content ? 1 : 0}:${t.answered ?? ''}:${t.waiting}`).join(',');
    const ids = (a: { askId: string }[]) => a.map((x) => x.askId).join(',');
    const need = (a: CloudSignInAsk[]) => a.map((x) => `${x.askId}:${x.reason}:${x.code ?? ''}`).join(',');
    const same =
      turnKey(turns) === turnKey(this.turnAsks) &&
      unsentKey(unsent) === unsentKey(this.unsentItems) &&
      need(signIns) === need(this.signInAsks) &&
      // Everything a card shows (its buttons' functions drop out), so one that changes under its id draws again.
      JSON.stringify(alerts) === JSON.stringify(this.alertItems) &&
      ids(next) === ids(this.asks) && ids(assistants.consents) === ids(this.assistantAsks.consents) && ids(assistants.writes) === ids(this.assistantAsks.writes);
    this.asks = next;
    this.assistantAsks = assistants;
    this.signInAsks = signIns;
    this.turnAsks = turns;
    this.unsentItems = unsent;
    this.alertItems = alerts;
    if (!same) for (const listener of this.listeners) listener(next);
  }
}
