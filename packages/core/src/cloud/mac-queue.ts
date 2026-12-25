import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportChatRecord } from '../mirror/chat-record.js';
import { latestPendingPlanQuestions } from '../plan/ask-user.js';
import { readThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { readQueue, setQueued } from './client/queue-client.js';
import { isKeptOnThisMac, readMirrorSettings } from './mac-mirror-settings.js';
import { QUEUED_ASK_AFTER_MS, QUEUED_EXPIRES_MS, QUEUED_KEPT_MS, QUEUED_NOT_TAKEN, questionBinding, verifyQueuedMessage, type QueuedItem, type QueuedMessage, type SignedQueuedMessage } from './queued-wire.js';
import { computeLogState } from './revocation-log.js';

/**
 * The owner Mac takes the messages its person left while it was away
 * (docs/system/self-hosted-cloud.md §25.3, T15a, C10). The cloud host only
 * held them, so everything is checked here: signed by a device that is still
 * on this Mac's copy of the list, made for this host, for a chat that is open,
 * answering the question still waiting, in a project not kept on this Mac, and
 * never run twice.
 *
 * What became of each id is kept in `queued.json`. `taken` is written before
 * the message is handed to the chat: found again after a crash, it may or may
 * not have gone, so the person is asked rather than it being sent again. What
 * once needed a yes never runs without one.
 */

/** Why a message is shown to the person here. `dropped` is only to be read: it was not sent. */
export type HeldMessage = { id: string; chatId: string; title: string; text: string; at: number; why: 'old' | 'unsure' | 'dropped' };

type Entry = { state: 'taken' | 'held' | 'dropped' | 'done' | 'refused'; at: number; reason?: string; why?: HeldMessage['why']; signed?: SignedQueuedMessage };
type Ledger = Record<string, Entry>;

export type MacQueueDeps = {
  dir: () => string;
  client: () => CloudClient | null;
  /** Hand the person's message to the chat, as a follow-up. Resolves once it is kept. */
  send: (thread: Thread, text: string) => Promise<void>;
  /** The messages waiting for the person here changed. */
  changed?: () => void;
  now?: () => number;
};

/**
 * Longer than the host can still list a message, so one that ran is never
 * called unsent for having been forgotten here. Counted from the later of when it was settled and when it says it
 * was written: a device with a fast clock must not be forgotten early.
 */
const REMEMBER_MS = QUEUED_EXPIRES_MS + QUEUED_KEPT_MS + 24 * 60 * 60 * 1000;

/** Waits for the person, who alone takes it off the list. */
const shown = (e: Entry | undefined) => e?.state === 'held' || e?.state === 'dropped' || (e?.state === 'taken' && e.why !== undefined);

export class MacQueue {
  private chain: Promise<unknown> = Promise.resolve();
  private held_: HeldMessage[] | null = null;

  constructor(private readonly deps: MacQueueDeps) {}

  private now = () => (this.deps.now ?? Date.now)();
  private file = () => join(this.deps.dir(), 'queued.json');

  private load(): Ledger {
    try {
      return JSON.parse(readFileSync(this.file(), 'utf8')) as Ledger;
    } catch {
      return {};
    }
  }

  private save(ledger: Ledger): void {
    const keep = Object.entries(ledger).filter(([, e]) => shown(e) || this.now() - e.at < REMEMBER_MS);
    mkdirSync(this.deps.dir(), { recursive: true });
    writeFileSync(`${this.file()}.tmp`, JSON.stringify(Object.fromEntries(keep)), { mode: 0o600 });
    renameSync(`${this.file()}.tmp`, this.file());
    this.held_ = null;
  }

  private put(id: string, entry: Entry): void {
    const ledger = this.load();
    const before = ledger[id];
    this.save({ ...ledger, [id]: entry });
    if (shown(entry) || shown(before)) this.deps.changed?.();
  }

  private forget(id: string): void {
    const { [id]: _gone, ...rest } = this.load();
    this.save(rest);
  }

  private until = (message: QueuedMessage) => Math.max(this.now(), message.at);

  /** What waits for the person at this Mac. */
  held(): HeldMessage[] {
    return (this.held_ ??= Object.entries(this.load()).flatMap(([id, e]) => {
      const m = shown(e) ? e.signed?.message : undefined;
      return m ? [{ id, chatId: m.chatId, title: readThread(m.chatId)?.title ?? 'A chat', text: m.text, at: m.at, why: e.state === 'dropped' ? 'dropped' : (e.why ?? 'old') }] : [];
    }));
  }

  private next<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The owner Mac's session, ready to be asked. */
  private owner(): CloudClient | null {
    const client = this.deps.client();
    return client?.role === 'owner' && !client.hold ? client : null;
  }

  /** Why this device may not leave messages, or null. */
  private refusedDevice(client: CloudClient, device: string): string | null {
    const host = client.hostKey ?? client.state.pinnedHostKey ?? '';
    if (!client.state.bootstrapKey) return 'this Mac has no list of your devices';
    const state = computeLogState(client.state.log, { host, bootstrapKeys: new Set([client.state.bootstrapKey]), applied: new Set(client.state.applied) });
    return state.enrolled.includes(device) && !state.removed.includes(device) ? null : 'that device was removed';
  }

  /** Why the message cannot go to its chat as things stand, or the chat. */
  private target(message: QueuedMessage): Thread | string {
    const thread = readThread(message.chatId);
    if (!thread || thread.status === 'archived') return 'that chat is gone from your Mac';
    // Kept after the device listed it: nothing of the project is the cloud's to reach.
    if (isKeptOnThisMac(readMirrorSettings(this.deps.dir()), thread.repoPath)) return 'that project is kept on your Mac';
    if (!message.ask) return thread;
    const pending = latestPendingPlanQuestions({
      messages: thread.messages,
      agentBlock: thread.agentBlock,
      dismissedQuestionSignature: thread.dismissedQuestionSignature,
      status: thread.status,
      userReplied: thread.queue.length > 0,
    });
    // The device read the mirrored chat: bind to the question as it reads there.
    const messages = exportChatRecord(thread).messages;
    const read = latestPendingPlanQuestions({ messages, status: thread.status });
    const binding = read && questionBinding(messages.at(-1)?.ts, read.id, read.signature);
    return pending && binding === message.ask ? thread : 'that question is no longer waiting';
  }

  /** `why`: the person said yes to one that was held. If the chat does not take it, it is held again. */
  private async run(id: string, signed: SignedQueuedMessage, thread: Thread, why?: HeldMessage['why']): Promise<void> {
    const at = this.until(signed.message);
    this.put(id, { state: 'taken', at, signed, ...(why ? { why } : {}) });
    try {
      await this.deps.send(thread, signed.message.text);
    } catch (err) {
      // Not kept by the chat: what ran unasked is tried again, what needed a yes waits for another.
      if (why) this.put(id, { state: 'held', why, at, signed });
      else this.forget(id);
      throw err;
    }
    this.put(id, { state: 'done', at });
  }

  /** Take what waits on the host. Safe to call often; one at a time. */
  drain(): Promise<void> {
    return this.next(async () => {
      const client = this.owner();
      if (!client) return;
      const ledger = this.load();
      // One already held here, and said to be, waits for the person: nothing to do for it until then.
      const items = (await readQueue(client)).filter((i) => !(i.state === 'held' && ledger[i.message?.id]?.state === 'held'));
      if (items.length === 0) return;
      // A device removed from elsewhere since this session opened is on the list by now.
      await client.sync();
      // A chat that cannot take one keeps its later ones waiting, so they stay in order; other chats go on.
      const failed = new Map<string, unknown>();
      for (const item of items) {
        const chat = String(item.message?.chatId);
        if (!failed.has(chat)) await this.take(client, item).catch((err: unknown) => failed.set(chat, err));
      }
      if (failed.size > 0) throw failed.values().next().value;
    });
  }

  private async take(client: CloudClient, item: QueuedItem): Promise<void> {
    const claimed = String(item.message?.id ?? '');
    const report = async (state: 'held' | 'delivered' | 'refused', reason?: string) => {
      if (state !== item.state) await setQueued(client, claimed, state, reason);
    };
    const message = verifyQueuedMessage(item);
    // Not remembered: an id in a message nobody signed must not stop the signed one.
    if (!message || message.host !== (client.hostKey ?? client.state.pinnedHostKey)) return report('refused', 'not signed by your device');
    const known = this.load()[message.id];
    if (known?.state === 'done') return report('delivered');
    if (known?.state === 'refused') return report('refused', known.reason);
    if (known?.state === 'held') return report('held');
    if (known?.state === 'dropped') return report('refused', QUEUED_NOT_TAKEN);
    const signed = { message, sig: item.sig };
    const hold = (why: HeldMessage['why']) => {
      this.put(message.id, { state: 'held', why, at: this.until(message), signed });
      return report('held');
    };
    // The host has it as held and this Mac does not know why: it asked once, so it asks again.
    if (known?.state === 'taken' || item.state === 'held') return hold('unsure');
    const refuse = (reason: string) => {
      this.put(message.id, { state: 'refused', reason, at: this.until(message) });
      return report('refused', reason);
    };
    const removed = this.refusedDevice(client, message.device);
    if (removed) return refuse(removed);
    const age = this.now() - message.at;
    if (item.state === 'dropped' || age > QUEUED_EXPIRES_MS) {
      this.put(message.id, { state: 'dropped', at: this.until(message), signed });
      return report('refused', QUEUED_NOT_TAKEN);
    }
    if (-age > QUEUED_ASK_AFTER_MS) return report('refused', 'the clock on that device is wrong'); // not remembered: it never ran
    const thread = this.target(message);
    if (typeof thread === 'string') return refuse(thread);
    if (age > QUEUED_ASK_AFTER_MS) return hold('old');
    await this.run(message.id, signed, thread);
    await report('delivered');
  }

  /** The person at this Mac answers for a held message, or puts away one that was dropped. */
  decide(id: string, send: boolean): Promise<{ ok: boolean; message: string }> {
    return this.next(async () => {
      const entry = this.load()[id];
      const gone = { ok: false, message: 'That message is no longer waiting.' };
      if (!entry?.signed || !shown(entry) || (send && entry.state === 'dropped')) return gone;
      const { message } = entry.signed;
      const at = this.until(message);
      const client = this.owner();
      if (entry.state === 'dropped') {
        this.put(id, { state: 'refused', reason: QUEUED_NOT_TAKEN, at });
        return { ok: true, message: 'Dismissed.' };
      }
      if (!client) return { ok: false, message: 'Your cloud host is not connected. Try again when it is.' };
      let reason = 'discarded on your Mac';
      if (send) {
        const thread = this.target(message);
        const no = this.refusedDevice(client, message.device) ?? (typeof thread === 'string' ? thread : null);
        if (!no) {
          try {
            await this.run(id, entry.signed, thread as Thread, entry.why ?? 'old');
          } catch (err) {
            return { ok: false, message: `Not sent: ${err instanceof Error ? err.message : 'the chat did not take it'}. It is still here.` };
          }
          await setQueued(client, id, 'delivered').catch(() => undefined);
          return { ok: true, message: 'Sent.' };
        }
        reason = no;
      }
      this.put(id, { state: 'refused', reason, at });
      await setQueued(client, id, 'refused', reason).catch(() => undefined);
      return { ok: !send, message: send ? `Not sent: ${reason}.` : 'Discarded.' };
    });
  }
}
