import { checkApproval } from '../approvals.js';
import { checkTurnAnswer, answerText, readTurnAsk, turnAnswerAsk, turnAskHeader, turnAskOptions, type TurnAnswer, type TurnAsk } from '../turn-ask.js';
import type { DeviceTrust } from './device-trust.js';
import type { WorkspaceEvent } from './wire.js';
import { newId, type WorkspaceAsk, type WorkspaceStore } from './workspace-store.js';

/**
 * A cloud workspace's open questions
 * (docs/system/self-hosted-cloud.md §26.1, F2): what a turn asks, what it waits
 * for, and the one way an ask is resolved, which is a person's signed answer.
 * The workspace can also take an ask back (the turn ended, Stop, the person
 * wrote a message instead); that is never an answer, and nothing runs for it.
 */

export type AskOutcome =
  | { kind: 'answered'; answer: TurnAnswer }
  /** Waited as long as a turn waits. A question or a plan stays open; a permission ask is taken back. */
  | { kind: 'held' }
  /** The person sent a message instead. It is their next message, not an answer. */
  | { kind: 'message' }
  | { kind: 'withdrawn' }
  /** It could not be asked at all; nothing was journaled. */
  | { kind: 'unavailable'; message: string };

/** How long a turn holds for an answer before it is told to stop and wait. */
export const ASK_HOLD_MS = 60 * 60_000;

/** What an answer from, or an ask to, a device or host that predates F2 is told. */
export const UPDATE_SIDEBOARD = 'Update Sideboard on this device and your cloud host';

export type AskDeskDeps = {
  store: WorkspaceStore;
  trust: DeviceTrust;
  workspaceId: string;
  /** The cloud host's identity key, and its current boot: what a signed answer is bound to. */
  hostKey: string;
  hostBoot(): string | null;
  /** The largest ask event the cloud host journals; null when it predates F2. */
  hostAskLimit(): number | null;
  forward(events: WorkspaceEvent[]): void;
  now(): number;
  holdMs?: number | undefined;
};

export type AskDecision = {
  state: 'applied' | 'refused';
  outcome: Record<string, unknown>;
  events: [WorkspaceEvent['kind'], Record<string, unknown>][];
  /** Set when this answer was taken. */
  taken?: { ask: WorkspaceAsk; content: TurnAsk; answer: TurnAnswer };
};

const refused = (outcome: Record<string, unknown>): AskDecision => ({ state: 'refused', outcome, events: [] });

export class AskDesk {
  private readonly waiting = new Map<string, (outcome: AskOutcome) => void>();

  constructor(private readonly deps: AskDeskDeps) {}

  /**
   * `from`: `turn` asks continue their chat with a message when the answer comes
   * after the turn stopped waiting. `closes`: a `turn` ask means nothing once
   * its turn ends (a permission prompt).
   */
  raise(chatId: string, content: TurnAsk, from: { from: 'turn' | 'host'; closes: 'turn' | 'answer' }): string {
    const askId = newId('q_');
    const ask: WorkspaceAsk = { askId, chatId, header: turnAskHeader(content), options: turnAskOptions(content), content, state: 'open', ...from, at: this.deps.now() };
    this.deps.forward(
      this.deps.store.commit(() => {
        this.deps.store.putAsk(ask);
        return { events: [['ask', { chatId, askId, header: ask.header, options: ask.options, content }]] };
      }),
    );
    return askId;
  }

  /**
   * Why the host would not take this ask. An older host refuses one over 4 KB
   * and then waits for it forever, holding back every later event, and it could
   * not carry an answer back anyway; so nothing is journaled.
   */
  private unsendable(chatId: string, content: TurnAsk): string | null {
    const limit = this.deps.hostAskLimit();
    if (limit === null) return `The person could not be asked: their cloud host is out of date. Tell them: "${UPDATE_SIDEBOARD}."`;
    const size = JSON.stringify({ chatId, askId: newId('q_'), header: turnAskHeader(content), options: turnAskOptions(content), content }).length;
    return size > limit ? `That is too long to send to the person (${size} characters; the limit is ${limit}). Make it shorter and ask again.` : null;
  }

  /** Raise an ask from a running turn and wait for what becomes of it. */
  ask(chatId: string, content: TurnAsk, opts: { closes: 'turn' | 'answer'; signal?: AbortSignal | undefined }): Promise<AskOutcome> {
    if (opts.signal?.aborted) return Promise.resolve({ kind: 'withdrawn' });
    const unsendable = this.unsendable(chatId, content);
    if (unsendable) return Promise.resolve({ kind: 'unavailable', message: unsendable });
    const askId = this.raise(chatId, content, { from: 'turn', closes: opts.closes });
    return new Promise((resolve) => {
      const done = (outcome: AskOutcome) => {
        if (!this.waiting.delete(askId)) return;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', gone);
        resolve(outcome);
      };
      // The asker stopped listening. A question stays open: its answer will continue the chat.
      const gone = () => {
        done({ kind: 'withdrawn' });
        if (opts.closes === 'turn') this.withdraw([askId], 'the turn stopped waiting');
      };
      const timer = setTimeout(() => {
        done({ kind: 'held' });
        if (opts.closes === 'turn') this.withdraw([askId], 'nobody answered in time');
      }, this.deps.holdMs ?? ASK_HOLD_MS);
      timer.unref?.();
      this.waiting.set(askId, done);
      opts.signal?.addEventListener('abort', gone, { once: true });
    });
  }

  /** Every ask, for the cloud host's row: only an open one still carries what it asked. */
  listed(): Record<string, unknown>[] {
    return this.deps.store.allAsks().map(({ content, ...ask }) => (ask.state === 'open' ? { ...ask, content } : ask));
  }

  /** Whether a turn is waiting on this ask right now. */
  isWaiting(askId: string): boolean {
    return this.waiting.has(askId);
  }

  /** Hand a taken answer to the turn that waits on it, after its commit. */
  deliver(askId: string, answer: TurnAnswer): void {
    this.waiting.get(askId)?.({ kind: 'answered', answer });
  }

  /**
   * The `answer` operation, decided inside the caller's commit (§18.4): the
   * first valid answer wins. Valid means signed by one of the person's devices,
   * over this ask and this answer, for this boot of the cloud host.
   */
  decide(chatId: string, payload: Record<string, unknown>): AskDecision {
    const { store, trust, workspaceId, hostKey, now } = this.deps;
    const ask = store.ask(typeof payload.askId === 'string' ? payload.askId : '');
    if (!ask || ask.chatId !== chatId) return refused({ reason: 'no such question' });
    if (ask.state === 'answered') return refused({ reason: 'already answered', by: ask.by ?? null, answer: ask.answer ?? null, at: ask.answeredAt ?? null });
    if (ask.state === 'withdrawn') return refused({ reason: 'no longer needed' });
    const content = readTurnAsk(ask.content);
    if (!content) return refused({ reason: 'no such question' });
    // A device or host from before F2: it sends no signature, or this workspace was told of no devices.
    if (payload.signed === undefined || trust.state().enrolled.length === 0) return refused({ reason: UPDATE_SIDEBOARD });
    const answer = checkTurnAnswer(content, payload.answer);
    if (!answer) return refused({ reason: 'not one of the choices' });
    const boot = this.deps.hostBoot();
    if (!boot) return refused({ reason: 'the workspace is not connected to your cloud host' });
    const used = new Set(store.allAsks().map((a) => a.nonce));
    const checked = checkApproval(payload.signed, {
      state: trust.state(),
      host: hostKey,
      boot,
      now: now(),
      nonceUsed: (nonce) => used.has(nonce),
      pending: turnAnswerAsk({ askId: ask.askId, workspaceId, chatId, ask: content, answer }),
    });
    if (!checked.ok) return refused({ reason: 'only an answer signed by one of your devices counts', why: checked.reason });
    if (checked.decision !== answer.decision) return refused({ reason: 'only an answer signed by one of your devices counts', why: 'decision-mismatch' });
    const text = answerText(content, answer).slice(0, 2000);
    const taken: WorkspaceAsk = { ...ask, state: 'answered', answer: text, by: checked.signer, answeredAt: now(), nonce: checked.payload.nonce };
    store.putAsk(taken);
    return {
      state: 'applied',
      outcome: { askId: ask.askId, answer: text },
      events: [['ask-resolved', { chatId, askId: ask.askId, by: checked.signer, answer: text.slice(0, 200) }]],
      taken: { ask: taken, content, answer },
    };
  }

  private open(keep: (ask: WorkspaceAsk) => boolean): string[] {
    return this.deps.store.allAsks().flatMap((a) => (a.state === 'open' && keep(a) ? [a.askId] : []));
  }

  /** Take asks back. Never an answer: a turn waiting on one is told so, and nothing is allowed. */
  private withdraw(askIds: string[], why: string, outcome: AskOutcome = { kind: 'withdrawn' }): void {
    const { store, forward, now } = this.deps;
    const asks = askIds.flatMap((id) => {
      const ask = store.ask(id);
      return ask?.state === 'open' ? [ask] : [];
    });
    if (asks.length > 0) {
      forward(
        store.commit(() => ({
          events: asks.map((ask) => {
            store.putAsk({ ...ask, state: 'withdrawn', answer: why, answeredAt: now() });
            return ['ask-resolved', { chatId: ask.chatId, askId: ask.askId, by: 'workspace', answer: why, withdrawn: true }];
          }),
        })),
      );
    }
    for (const id of askIds) this.waiting.get(id)?.(outcome);
  }

  /** The person wrote a message: questions and plans give way to it. A permission prompt never does. */
  release(chatId: string): void {
    this.withdraw(this.open((a) => a.chatId === chatId && a.from === 'turn' && a.closes === 'answer'), 'a message was sent instead', { kind: 'message' });
  }

  turnEnded(chatId: string): void {
    this.withdraw(this.open((a) => a.chatId === chatId && a.closes === 'turn'), 'the turn ended');
  }

  /** Stop and archive: nothing this chat asked is waited on any more. */
  stopped(chatId: string): void {
    this.withdraw(this.open((a) => a.chatId === chatId && a.from === 'turn'), 'the chat was stopped');
  }

  /** At boot: the process that was asking is gone, so a permission prompt has nothing left to allow. */
  recover(): void {
    this.withdraw(this.open((a) => a.closes === 'turn'), 'the workspace stopped');
  }
}
