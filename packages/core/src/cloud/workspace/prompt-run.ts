import { maskTokens } from '../github/credentials.js';
import { normalizeThinkingEffort, type ThinkingEffort } from '../../types/thinking-effort.js';
import { PROMPT_ATTACHMENTS_MAX, type PromptAttachment } from '../automation/prompt-types.js';
import { CANNOT_RUN_MAX_CHARS, maskRunText, PROMPT_RUN_PRINCIPAL, quietRun, RUN_POST_MAX_CHARS, type PromptRunEnd, type PromptRunPayload, type PromptRunTrial, type RunLoud } from './prompt-run-wire.js';
import { hasNoCheckout, type WorkspaceBoot, type WorkspaceEvent } from './wire.js';
import type { OpContext } from './workspace-ops.js';
import type { Chat, QueuedSend, Turn, WorkspaceStore, WsReceipt } from './workspace-store.js';

/**
 * A prompt automation's firing inside a workspace
 * (docs/system/cloud-automations-prompts.md): the cloud host's `prompt-run`
 * operation, the turn it becomes, and what that turn's end says of the run.
 * One run is one turn. Its id stays on the queued message, then on the turn.
 */

/** A new chat's settings, as approved. A chat the automation continues keeps its own. */
export type ChatSettings = { model: string | null; effort: ThinkingEffort | null; fast: boolean | null; planMode: boolean | null };

/**
 * A run on its turn. `reset`: the checkout has still to go back to the default
 * branch. `files`: the digest of its bundle (run-folder-wire.ts), still to be laid out.
 * `postsTo`: the chat it may post to; `posted`: what it posted there.
 * `shown`: it presented something. `loud` and `reply`: what its turn ended with,
 * where that is something to tell (`PromptRunEnd.loud`).
 */
export type TurnRun = { id: string; reset?: true; files?: string; cannot?: string; error?: string; postsTo?: string; posted?: string; shown?: true; loud?: RunLoud; reply?: string; trial?: PromptRunTrial };

/** A run still waiting for its turn, with what its message is started with. */
export type QueuedRun = TurnRun & { settings: ChatSettings; attachments: PromptAttachment[] };

export type SendExtras = Pick<QueuedRun, 'settings' | 'attachments'>;

const TEXT_MAX = 100_000;

/** Their size is bounded by the frame that carried them (host-link.ts) and by the spec the person signed. */
function attachmentsOf(raw: unknown): PromptAttachment[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > PROMPT_ATTACHMENTS_MAX) return null;
  const whole = (a: Partial<PromptAttachment> | null) => !!a && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.kind === 'string' && typeof a.content === 'string';
  return raw.every(whole) ? (raw as PromptAttachment[]) : null;
}

export function parsePromptRun(raw: Record<string, unknown>): PromptRunPayload | null {
  const p = raw as Partial<PromptRunPayload>;
  const attachments = attachmentsOf(p.attachments);
  if (typeof p.run !== 'string' || !p.run || p.run.length > 200 || typeof p.chatId !== 'string') return null;
  if (typeof p.text !== 'string' || !p.text || p.text.length > TEXT_MAX || !attachments) return null;
  return {
    run: p.run,
    chatId: p.chatId,
    title: typeof p.title === 'string' && p.title ? p.title.slice(0, 200) : p.text.slice(0, 60),
    text: p.text,
    attachments,
    bundle: typeof p.bundle === 'string' && p.bundle ? p.bundle.slice(0, 100) : null,
    model: typeof p.model === 'string' && p.model ? p.model.slice(0, 200) : null,
    effort: normalizeThinkingEffort(p.effort) ?? null,
    fast: typeof p.fast === 'boolean' ? p.fast : null,
    planMode: typeof p.planMode === 'boolean' ? p.planMode : null,
    reset: p.reset === true,
    ...(typeof p.postsTo === 'string' && p.postsTo ? { postsTo: p.postsTo.slice(0, 200) } : {}),
    ...(p.trial === true ? { trial: true } : {}),
  };
}

/**
 * Whether a run's checkout goes back to the default branch: only an automation's
 * own, never a person's workspace, and only where there is a repository.
 */
export const resetsCheckout = (boot: Pick<WorkspaceBoot, 'kind' | 'promptAutomation' | 'repo'>, asked: boolean): boolean =>
  asked && Boolean(boot.promptAutomation) && !hasNoCheckout(boot.kind) && Boolean(boot.repo);

const hasRun = (chat: Chat, run: string) => chat.turns.some((t) => t.run?.id === run) || chat.queue.some((q) => q.run?.id === run);

export type OpOutcome = { events: [WorkspaceEvent['kind'], Record<string, unknown>][]; receipt: WsReceipt; after?: () => Promise<void> };

/** The `prompt-run` operation, inside workspace-ops.ts's one commit. */
export function applyPromptRun(
  ctx: OpContext,
  op: { opId: string; principal: unknown; payload: Record<string, unknown> },
  chatId: string,
  receipt: (state: WsReceipt['state'], outcome: Record<string, unknown>) => WsReceipt,
): OpOutcome {
  const refused = (reason: string): OpOutcome => ({ events: [], receipt: receipt('refused', { reason }) });
  // Only the cloud host's own claim: no device can send under this name (prompt-run-wire.ts).
  if (op.principal !== PROMPT_RUN_PRINCIPAL) return refused('not this workspace’s operation');
  const p = parsePromptRun(op.payload);
  if (!p) return refused('not a run');
  // Only an automation's own workspace takes files, and only the ones that arrived: it would run without them.
  const files = p.bundle !== null && ctx.boot.kind === 'automation' && ctx.boot.promptAutomation && ctx.runFiles?.(p.run, p.bundle) ? p.bundle : null;
  if (p.bundle !== null && !files) return refused('this cloud workspace cannot take a run’s files: the ones it names are not here');
  const chats = ctx.store.allChats();
  // Sent again under another operation: one firing runs once.
  if (chats.some((c) => hasRun(c, p.run))) return { events: [], receipt: receipt('applied', { already: true }) };
  let chat = ctx.store.chat(chatId);
  if (chat?.state === 'archived') return refused('archived');
  const reset = resetsCheckout(ctx.boot, p.reset);
  // The reset moves the files under whatever is working there, and a new run folder ends what runs.
  if ((reset || files) && chats.some((c) => c.state === 'open' && (ctx.running.has(c.chatId) || (c.queue.length > 0 && !ctx.chats.parked(c.chatId))))) {
    return refused('another chat in this automation’s workspace is still working');
  }
  const created = !chat;
  // The person approved these words, by signing them (prompt-spec.ts).
  chat ??= { chatId, title: p.title, state: 'open', owner: null, startedBy: 'person', turns: [], queue: [], createdAt: ctx.now() };
  const busy = ctx.running.has(chatId) || chat.queue.length > 0;
  const settings: ChatSettings = { model: p.model, effort: p.effort, fast: p.fast, planMode: p.planMode };
  const run: QueuedRun = { id: p.run, ...(reset ? { reset: true as const } : {}), ...(files ? { files } : {}), ...(p.postsTo ? { postsTo: p.postsTo } : {}), ...(p.trial ? { trial: {} } : {}), settings, attachments: p.attachments };
  chat.queue.push({ opId: op.opId, text: p.text, at: ctx.now(), run });
  ctx.store.upsertChat(chat);
  ctx.busy();
  const { title } = chat;
  const after = async () => {
    const extras: SendExtras = { settings, attachments: p.attachments };
    await (busy ? ctx.chats.send(chatId, title, p.text, extras) : ctx.sendAndStart(chatId, title, p.text, extras));
    ctx.asks.release(chatId);
  };
  return {
    after,
    // A new chat’s message is counted by the `send` after it, which says whether it waits.
    events: [...(created ? ([['row', { ...ctx.row(chat), queued: 0 }]] as OpOutcome['events']) : []), ['send', { chatId, opId: op.opId, queued: busy, askedBy: 'person' }]],
    receipt: receipt('applied', { queued: busy }),
  };
}

/** The run a turn carries, from the queued message it answers. */
export function turnRun(sent: QueuedSend | undefined): { run?: TurnRun } {
  if (!sent?.run) return {};
  const { id, reset, files, postsTo, trial } = sent.run;
  return { run: { id, ...(reset ? { reset } : {}), ...(files ? { files } : {}), ...(postsTo ? { postsTo } : {}), ...(trial ? { trial } : {}) } };
}

/** What a run's turn ended with, kept on it as it ends, where that is something to tell. `error`: why it failed. `secrets`: its launches'. */
export function runReply(turn: Turn, state: Turn['state'], messages: readonly { role: string; text: string }[], error?: string, secrets: readonly string[] = []): { run?: TurnRun } {
  if (!turn.run) return {};
  const failed = state === 'failed' && !turn.run.cannot && Boolean(error);
  const run = failed ? { ...turn.run, error: error! } : turn.run;
  // A trial tells nobody anything; why it failed is its result.
  if (run.trial) return failed ? { run } : {};
  const reply = [...messages].reverse().find((m) => m.role === 'agent' && m.text.trim())?.text;
  // A turn that failed is told as a failure: of its words, only what is more than “OK”.
  if (quietRun({ done: true, shown: run.shown === true, reply })) return { run };
  if (reply !== undefined) return { run: { ...run, loud: 'words', reply: maskRunText(reply, secrets).slice(0, RUN_POST_MAX_CHARS) } };
  return state === 'done' && !run.cannot ? { run: { ...run, loud: 'none' } } : { run };
}

/** What a run's turn adds to the body of the event that ends it. */
export function runEnd(turn: Turn | undefined): { promptRun?: PromptRunEnd } {
  if (!turn?.run) return {};
  const { id, cannot, error, loud, trial } = turn.run;
  return { promptRun: { run: id, ...(cannot ? { cannot } : {}), ...(error ? { error } : {}), ...(loud ? { loud } : {}), ...(trial ? { trial } : {}) } };
}

/** The running turn of a chat: the last one, while it runs. */
const running = (chat: Chat | null): Turn | null => {
  const turn = chat?.turns.at(-1);
  return turn?.state === 'running' ? turn : null;
};

export class PromptRunTurns {
  constructor(private readonly store: WorkspaceStore) {}

  isRun(chatId: string): boolean {
    return Boolean(running(this.store.chat(chatId))?.run);
  }

  /** Whether a run's turn ended well; null while it has no turn that ended. */
  counted(run: string): boolean | null {
    for (const chat of this.store.allChats()) {
      const turn = chat.turns.find((t) => t.run?.id === run);
      if (turn) return turn.state === 'running' ? null : turn.state === 'done' && !turn.run!.cannot;
    }
    return null;
  }

  /** `automation_cannot_run`. False when this turn is no run's. */
  cannot(chatId: string, reason: string): boolean {
    return this.update(chatId, (run) => ({ ...run, cannot: maskTokens(reason.trim()).slice(0, CANNOT_RUN_MAX_CHARS) }));
  }

  /** The chat the running turn may post to, or null: a run's own turn only. */
  postsTo(chatId: string): string | null {
    const run = running(this.store.chat(chatId))?.run;
    return run && !run.trial ? (run.postsTo ?? null) : null;
  }

  /** `send_to_chat` in a run: kept on the turn until the host takes it. False: this turn posts nowhere. */
  post(chatId: string, message: string): boolean {
    if (!this.postsTo(chatId)) return false;
    return this.update(chatId, (run) => ({ ...run, posted: [run.posted, maskTokens(message.trim())].filter(Boolean).join('\n\n').slice(0, RUN_POST_MAX_CHARS) }));
  }

  /** The running run's turn presented something: it is not a quiet one. */
  shown(chatId: string): void {
    this.update(chatId, (run) => ({ ...run, shown: true }));
  }

  /** The last words of a run's turn, where they are something to tell. */
  reply(run: string): string | null {
    for (const chat of this.store.allChats()) {
      const turn = chat.turns.find((t) => t.run?.id === run);
      if (turn) return turn.run!.reply ?? null;
    }
    return null;
  }

  /** What a run posted, over its turn. */
  posted(run: string): string | null {
    for (const chat of this.store.allChats()) {
      const turn = chat.turns.find((t) => t.run?.id === run);
      if (turn) return turn.run!.posted ?? null;
    }
    return null;
  }

  /** What a trial run's turn said of the found path, and whether it tried to ask. */
  trial(chatId: string, said: PromptRunTrial): boolean {
    return this.update(chatId, (run) => (run.trial ? { ...run, trial: { ...run.trial, ...said, ...(said.why ? { why: maskTokens(said.why.trim()).slice(0, CANNOT_RUN_MAX_CHARS) } : {}) } } : run));
  }

  /**
   * The run the running turn works for: its own, or, for the host's own follow-up
   * (a retry or crash-continue, which answers no message), that of the last turn
   * that answered one. Nobody is watching either.
   */
  runOf(chatId: string): TurnRun | undefined {
    const chat = this.store.chat(chatId);
    const turn = running(chat);
    if (!turn) return undefined;
    return turn.sendOpId ? turn.run : [...chat!.turns].reverse().find((t) => t.sendOpId)?.run;
  }

  /**
   * Before the run's setup: its reset, and the last run's folder cleared, once.
   * Resolves with what to tell the agent. A failure ends the run with the reason,
   * so it never works on what an earlier run left: the host's own follow-up still
   * owes it.
   */
  async prepare(chatId: string, ready: (run: TurnRun) => Promise<string | null>): Promise<string | null> {
    const run = this.runOf(chatId);
    if (!run?.reset && !run?.files) return null;
    const why = run.reset ? 'the checkout could not be put back on the default branch' : 'the last run’s files could not be cleared';
    // With files still to lay out, both are owed until they are.
    return this.step(chatId, why, () => ready(run), run.files ? null : run.id);
  }

  /** After setup: the run's files laid out and its command run, once. */
  async lay(chatId: string, lay: (files: string) => Promise<string>): Promise<string | null> {
    const run = this.runOf(chatId);
    if (!run?.files) return null;
    return this.step(chatId, 'the run’s files could not be laid out', () => lay(run.files!), run.id);
  }

  private async step<T>(chatId: string, why: string, work: () => Promise<T>, done: string | null): Promise<T> {
    try {
      const out = await work();
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        for (const t of chat.turns) {
          if (done && t.run?.id === done) {
            delete t.run.reset;
            delete t.run.files;
          }
        }
        // An earlier try in this same turn may have failed: the agent has not started, so `cannot` can only be that.
        delete running(chat)?.run?.cannot;
        this.store.upsertChat(chat);
        return { events: [] };
      });
      return out;
    } catch (err) {
      this.cannot(chatId, `${why}: ${(err as Error).message}`);
      throw err;
    }
  }

  private update(chatId: string, change: (run: TurnRun) => TurnRun): boolean {
    let found = false;
    this.store.commit(() => {
      const chat = this.store.chat(chatId);
      const turn = running(chat);
      if (chat && turn?.run) {
        turn.run = change(turn.run);
        this.store.upsertChat(chat);
        found = true;
      }
      return { events: [] };
    });
    return found;
  }
}
