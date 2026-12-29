import { cloudLink, refuseCloudAttachments } from '../cloud/cloud-led.js';
import { expandCanonicalGitRequest } from '../git/agent-git-actions.js';
import type { GitForge } from '../git/remote-forge.js';
import {
  joinSteerPrompt,
  livePartsShowAgentReply,
  messagesWithRewrittenUserPrompt,
  trailingUnansweredUserText,
} from '../composer/agent-has-replied.js';
import { expandComposerPrompt } from '../composer/expand.js';
import { takesCardMessage } from '../mcp-ui/card-message.js';
import { isQuotedPrompt, isScriptOutput } from '../composer/script-output.js';
import { CARD_MESSAGE_NOT_SENT, isCardMessage } from '../mcp-ui/frame-confirm.js';
import {
  alignQueueAttachments,
  alignQueuePerson,
  appendQueuedItem,
  consumeComposerAttachments,
  mergeTurnAttachments,
  packQueuePerson,
  sameTurnAttachments,
} from '../composer/consume-attachments.js';
import { thisProcessShouldDrainAgentQueues } from '../store/desktop-host.js';
import { takePersonSend } from '../store/person-turn.js';
import { readThread, updateThread, withThreadLock } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { followUpBehavior, type FollowUpBehavior } from '../store/app-settings.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import type { OrchestratorEvent, Thread, ThreadAttachment, ThreadMessage } from '../types/thread.js';
import { buildQueuedWake, type WakeNotice } from './queued-wake.js';
import { mayJoinSteer } from './steer-author.js';

/** `join` waits behind a running turn. Settings still use `queue` or `steer`. */
export type SendFollowUp = FollowUpBehavior | 'join';

/** True when this send should stop the in-flight turn. `join` and `queue` never do. */
export function sendFollowUpInterrupts(followUp: SendFollowUp, busy: boolean): boolean {
  return followUp === 'steer' && busy;
}

/**
 * Desktop/CLI pass follow-up explicitly. Internal sends (child-halt
 * "Sideboard: …" notices, Slack, schedules) omit it — orchestrators then
 * use Settings → Follow-up behavior (default steer) so those do not sit
 * in the queue while the user asked to interrupt.
 *
 * `ask_git` passes {@link resolveOrchChildFollowUp} so those prompts steer.
 * `send_to_chat` passes `join`. That merges only while the prompt is still
 * queued or not yet handed to the process. Once the process has started, the
 * new text waits behind the turn and the running prompt is left as sent.
 * Create/reuse first prompts still queue unless the caller opts in.
 */
export function resolveSendFollowUp(
  thread: Pick<Thread, 'sourceType' | 'repoPath'>,
  requested?: FollowUpBehavior,
): FollowUpBehavior {
  if (requested === 'steer' || requested === 'queue') return requested;
  return isOrchestratorThread(thread) ? followUpBehavior() : 'queue';
}

export function beginOpenSteerDraft(text: string, person = false): OpenSteerDraft {
  return { text, spawned: false, attachments: [], person };
}

/** Park this turn's files on the draft, then return the list the user bubble should show. */
export function seedOpenSteerAttachments(
  draft: OpenSteerDraft | undefined,
  sent: ThreadAttachment[] | undefined,
): ThreadAttachment[] {
  if (!draft) return [...(sent ?? [])];
  draft.attachments = mergeTurnAttachments(sent, draft.attachments);
  return draft.attachments ?? [];
}

/** Files to expand into the agent prompt. Continue turns never resend images. */
export function openSteerTurnAttachments(
  draft: OpenSteerDraft | undefined,
  fallback: ThreadAttachment[],
  autoContinue: boolean,
): ThreadAttachment[] {
  if (autoContinue) return [];
  return [...(draft?.attachments ?? fallback)];
}

/** Mark the draft spawned and rebuild the prompt if a follow-up image arrived late. */
export function promptAfterJoinedSteer(input: {
  draft: OpenSteerDraft | undefined;
  autoContinue: boolean;
  expandedAttachments: ThreadAttachment[];
  threadId: string;
  promptText: string;
  agentPrompt: string;
  expandedPrompt: string;
  worktreePath: string;
  /** Project checkout. */
  repoPath?: string | null;
  gitForge?: GitForge | null;
}): string {
  if (input.draft) input.draft.spawned = true;
  return promptForJoinedSteer({
    threadId: input.threadId,
    promptText: input.promptText,
    latestPrompt: input.draft?.text ?? input.promptText,
    agentPrompt: input.agentPrompt,
    expandedPrompt: input.expandedPrompt,
    worktreePath: input.worktreePath,
    repoPath: input.repoPath,
    attachments: input.expandedAttachments,
    latestAttachments: openSteerTurnAttachments(
      input.draft,
      input.expandedAttachments,
      input.autoContinue,
    ),
    gitForge: input.gitForge,
  });
}

export type OpenSteerDraft = {
  text: string;
  spawned: boolean;
  /** The person sent this turn's prompt (`Thread.queuePerson`). */
  person?: boolean;
  /**
   * Files this unanswered turn should send. Steer follow-ups that arrive
   * before the process starts append here — the text join alone used to drop
   * images, so the agent was spawned without them.
   */
  attachments?: ThreadAttachment[];
};

/** Maps and callbacks `send` needs without pulling the orchestrator class along. */
export type EnqueueSendHost = {
  activeTurns: { has(id: string): boolean };
  startingTurns: { has(id: string): boolean };
  openSteerPrompt: Map<string, OpenSteerDraft>;
  reusedUserPrompt: Set<string>;
  crashContinued: { delete(id: string): void };
  jobContinueCount: { delete(id: string): void };
  jobContinueNudged: { delete(id: string): void };
  haltDrain: { delete(id: string): void; has(id: string): boolean };
  emit(event: OrchestratorEvent): void;
  armDrain(threadId: string): void;
  requireThread(ref: string): Thread;
  pidAlive(pid: number): boolean;
};

/** Replace the unanswered user bubble when a steer follow-up is joined onto it. */
export function rewriteTrailingUserPrompt(
  threadId: string,
  from: string,
  to: string,
  attachments?: ThreadAttachment[],
): void {
  const thread = readThread(threadId);
  if (!thread) return;
  const messages = messagesWithRewrittenUserPrompt(thread.messages, from, to, attachments);
  if (!messages) return;
  updateThread(threadId, { messages });
}

/**
 * Keep the user bubble already rewritten when steer joined onto a prompt the
 * process was spawned with. Returns true when `appendMessage` should be skipped.
 */
export function reuseJoinedUserBubble(
  reused: { delete(id: string): boolean },
  threadId: string,
  messages: ThreadMessage[],
  promptText: string,
): boolean {
  if (!reused.delete(threadId)) return false;
  // The rewritten user row can sit above a partial agent reply. Matching only
  // the last message appends a second copy of the combined prompt.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.origin === 'continue' || message.role === 'summary') continue;
    if (message.role !== 'user') continue;
    return message.text === promptText;
  }
  return false;
}

/** Swap the expanded prompt when steer joined more text after expansion. */
export function promptForJoinedSteer(input: {
  threadId: string;
  promptText: string;
  latestPrompt: string;
  agentPrompt: string;
  expandedPrompt: string;
  worktreePath: string;
  /** Files already baked into `expandedPrompt`. */
  attachments: ThreadAttachment[];
  /** Files the turn should send now, including a follow-up image. */
  latestAttachments?: ThreadAttachment[];
  repoPath?: string | null;
  gitForge?: GitForge | null;
}): string {
  const latestAttachments = input.latestAttachments ?? input.attachments;
  const textSame = input.latestPrompt === input.promptText;
  if (textSame && sameTurnAttachments(input.attachments, latestAttachments)) {
    return input.agentPrompt;
  }
  if (!textSame) {
    rewriteTrailingUserPrompt(input.threadId, input.promptText, input.latestPrompt);
  }
  const { agentPrompt: expandedLatest } = expandComposerPrompt(
    input.worktreePath,
    expandCanonicalGitRequest(input.latestPrompt, {
      forge: input.gitForge,
      worktreePath: input.worktreePath,
    }),
    { attachments: latestAttachments },
  );
  return input.expandedPrompt && input.agentPrompt.endsWith(input.expandedPrompt)
    ? input.agentPrompt.slice(0, -input.expandedPrompt.length) + expandedLatest
    : `${input.agentPrompt}\n\n${expandedLatest}`;
}

function clearSendBookkeeping(host: EnqueueSendHost, threadId: string): void {
  host.crashContinued.delete(threadId);
  host.jobContinueCount.delete(threadId);
  host.jobContinueNudged.delete(threadId);
  host.haltDrain.delete(threadId);
}

/**
 * Queue a prompt. A steer that arrives before the agent has replied is joined
 * onto the open prompt (`Work on issue A` + `And B`) instead of replacing it,
 * when the same side wrote both (`steer-author.ts`): a person's message is never
 * appended to a wake, so it keeps its own transcript row.
 * `join` uses that merge only when the process has not been started. After
 * start it appends behind the turn and does not rewrite the prompt already sent.
 * Returns whether the caller should still interrupt via send-now.
 */
export async function enqueueThreadSend(
  host: EnqueueSendHost,
  threadRef: string,
  prompt: string,
  opts?: { followUp?: SendFollowUp; attachments?: Thread['attachments'] },
): Promise<{ thread: Thread; shouldSteer: boolean }> {
  const fromPerson = takePersonSend(); // before any await: this call, not a send it sets off
  const thread = host.requireThread(threadRef);
  if (thread.status === 'archived') {
    throw new Error(`Thread is archived: ${thread.id}`);
  }
  let shouldSteer = false;
  const sent = await withThreadLock(thread.id, async () => {
    const current = host.requireThread(thread.id);
    if (current.status === 'archived') {
      throw new Error(`Thread is archived: ${thread.id}`);
    }
    const requested = opts?.followUp;
    const join = requested === 'join';
    // A cloud-run chat's message waits behind its turn there: joining or steering would send the open prompt twice.
    const followUp = cloudLink(current.id) ? 'queue' : resolveSendFollowUp(
      current,
      join ? 'steer' : requested,
    );
    // [] is this turn's files. Omitting attachments takes chips staged on the Mac.
    const explicit = opts?.attachments;
    const consumed =
      explicit !== undefined
        ? { attachments: current.attachments, consumed: explicit }
        : consumeComposerAttachments(current);
    refuseCloudAttachments(current.id, consumed.consumed); // before anything is taken: the chips and the text stay
    const inFlightEarly =
      host.activeTurns.has(thread.id) ||
      host.startingTurns.has(thread.id) ||
      current.status === 'running';
    // Asked again under the lock: a card never waits behind a turn that may end in a question.
    if (isCardMessage(prompt) && (inFlightEarly || !takesCardMessage(current))) {
      throw new Error(CARD_MESSAGE_NOT_SENT);
    }
    const agentHasRepliedEarly = livePartsShowAgentReply(readTurnLiveParts(current.id));
    const draft = host.openSteerPrompt.get(current.id);
    const queuedHead =
      !inFlightEarly && current.status === 'queued' && current.queue.length > 0
        ? current.queue[0]!
        : null;
    // Join can fold into a prompt the process has not received. Once spawned,
    // the process already has the old text — rewriting the bubble would lie.
    const joinCanMerge =
      (draft != null && !draft.spawned) || (!inFlightEarly && queuedHead != null);
    const open =
      followUp === 'steer' && !agentHasRepliedEarly && (!join || joinCanMerge)
        ? (draft?.text ?? (inFlightEarly ? trailingUnansweredUserText(current.messages) : queuedHead))
        : null;
    const openIsPerson = draft
      ? Boolean(draft.person)
      : queuedHead != null
        ? Boolean(current.queuePerson?.[0])
        : undefined;
    // Nothing joins onto a script's output, and interrupting its turn carries it over.
    const foreign =
      open != null && (isScriptOutput(open) || !mayJoinSteer({ open, openIsPerson, prompt, fromPerson }));
    // Sideboard's or an agent's words wait behind a person's prompt rather than
    // jump it. So does anything this process cannot carry over an interrupt.
    const waits = foreign && ((inFlightEarly && !draft) || (!fromPerson && openIsPerson === true));
    // A card's message stays on its own: nothing is joined under its heading.
    let unanswered = open != null && !foreign && !isQuotedPrompt(open) ? open : null;
    // The queue slot a joined prompt lives in.
    let slot = 0;
    // This steer interrupts a turn it may not join: that turn's prompt is carried over.
    const interrupts = foreign && !waits && inFlightEarly && draft != null;
    if (interrupts && fromPerson && current.unansweredPrompt?.prompt === open) {
      // Their earlier steer is already interrupting this turn: join that one, so
      // the two run in the order they were sent. A queue-mode message is not it:
      // this steer interrupts and runs ahead of that, as any steer does.
      const at = current.queue.indexOf(current.unansweredPrompt.message);
      if (at >= 0 && current.queuePerson?.[at]) {
        unanswered = current.queue[at]!;
        slot = at;
      }
    }
    const joinsWaiting = foreign && unanswered != null;
    // Before any agent output, steer appends onto the open prompt so the
    // agent is sent one message ("Work on issue A" + "And B"). After the
    // agent has replied, steer still interrupts and jumps the new text ahead.
    if (unanswered != null && (joinsWaiting || (draft ? !draft.spawned : queuedHead != null))) {
      clearSendBookkeeping(host, thread.id);
      const combined = joinSteerPrompt(unanswered, prompt);
      if (draft && !draft.spawned && !joinsWaiting) {
        draft.text = combined;
        if (consumed.consumed.length > 0) {
          draft.attachments = mergeTurnAttachments(draft.attachments, consumed.consumed);
        }
        rewriteTrailingUserPrompt(current.id, unanswered, combined, consumed.consumed);
        // The process has not been spawned, so this image never reaches a queue
        // slot. Clear the composer or the chip sits in the box after send.
        if (explicit === undefined && consumed.consumed.length > 0) {
          updateThread(current.id, { attachments: consumed.attachments });
        }
      } else {
        const queue = current.queue.slice();
        queue[slot] = combined;
        const queueAttachments = alignQueueAttachments(queue.length, current.queueAttachments);
        if (consumed.consumed.length > 0) {
          queueAttachments[slot] = [...(queueAttachments[slot] ?? []), ...consumed.consumed];
        }
        const queuePerson = alignQueuePerson(queue.length, current.queuePerson);
        queuePerson[slot] ||= fromPerson; // a person's text joined onto it makes it theirs
        const patch: Partial<Thread> = { queue, queueAttachments, queuePerson: packQueuePerson(queuePerson) };
        if (joinsWaiting) patch.unansweredPrompt = { prompt: open!, message: combined };
        if (explicit === undefined && consumed.consumed.length > 0) {
          patch.attachments = consumed.attachments;
        }
        updateThread(current.id, patch);
        host.emit({ type: 'queue_changed', threadId: current.id, queue });
      }
      if (thisProcessShouldDrainAgentQueues() && !inFlightEarly) {
        host.armDrain(current.id);
      }
      return host.requireThread(current.id);
    }
    const promptToQueue = unanswered != null ? joinSteerPrompt(unanswered, prompt) : prompt;
    if (unanswered != null) {
      if (draft) {
        draft.text = promptToQueue;
        if (consumed.consumed.length > 0) {
          draft.attachments = mergeTurnAttachments(draft.attachments, consumed.consumed);
        }
      }
      rewriteTrailingUserPrompt(current.id, unanswered, promptToQueue, consumed.consumed);
      host.reusedUserPrompt.add(current.id);
    }
    const queued = appendQueuedItem(
      current.queue,
      current.queueAttachments,
      promptToQueue,
      consumed.consumed,
      current.queuePerson,
      fromPerson,
    );
    clearSendBookkeeping(host, thread.id);
    const inFlight =
      host.activeTurns.has(thread.id) ||
      host.startingTurns.has(thread.id) ||
      current.status === 'running';
    // Same interrupt as before: a running turn, or anything already parked.
    // A follow-up that was joined onto a prompt the process has not received
    // yet returned above and does not start a second turn.
    shouldSteer = sendFollowUpInterrupts(
      join || waits ? 'join' : followUp,
      inFlight || current.queue.length > 0,
    );
    const patch: Partial<Thread> = queued;
    if (interrupts) patch.unansweredPrompt = { prompt: open!, message: promptToQueue };
    if (explicit === undefined && consumed.consumed.length > 0) {
      patch.attachments = consumed.attachments;
    }
    if (!inFlight) patch.status = 'queued';
    // Stale agentPid from a dead MCP/desktop child can pin drainQueue forever.
    const pid = current.agentPid;
    if (typeof pid === 'number' && pid > 0 && !host.pidAlive(pid)) {
      patch.agentPid = null;
    }
    updateThread(thread.id, patch);
    host.emit({ type: 'queue_changed', threadId: thread.id, queue: queued.queue });
    if (!inFlight) {
      host.emit({ type: 'status_changed', threadId: thread.id, status: 'queued' });
    }
    // MCP/CLI enqueue only while the board is alive — otherwise the turn
    // runs in a stdio child with no renderer IPC (blank worktree chat).
    // Steer promotes via sendQueuedMessageNow after the lock.
    if (thisProcessShouldDrainAgentQueues() && !shouldSteer) {
      host.armDrain(thread.id);
    }
    return host.requireThread(thread.id);
  });
  return { thread: sent, shouldSteer };
}

/**
 * Fold child → parent notices into the parent's one queued wake
 * (`queued-wake.ts`), or queue a new wake when none is waiting. Never joins
 * onto another prompt: a wake is its own queue item, so the parent's own
 * prompt is never rewritten (from an MCP process the parent's live turn is
 * not visible, and a steer used to glue each notice onto it again). A wake
 * never interrupts the running turn: a wait in that turn takes it
 * (`wait-inbox.ts`), or it runs after the turn.
 */
export async function enqueueWake(
  host: EnqueueSendHost,
  threadRef: string,
  notices: readonly WakeNotice[],
): Promise<Thread> {
  const thread = host.requireThread(threadRef);
  if (thread.status === 'archived') {
    throw new Error(`Thread is archived: ${thread.id}`);
  }
  return withThreadLock(thread.id, async () => {
    const current = host.requireThread(thread.id);
    if (current.status === 'archived') {
      throw new Error(`Thread is archived: ${thread.id}`);
    }
    const prev = current.queuedWake ?? null;
    // The record only counts while its text is still a queued item: once that
    // item started, or the person edited or removed it, a new wake starts.
    const at = prev ? current.queue.indexOf(prev.text) : -1;
    const wake = buildQueuedWake(at >= 0 ? prev : null, notices);
    const aligned = alignQueueAttachments(current.queue.length, current.queueAttachments);
    let queue: string[];
    let queueAttachments: ThreadAttachment[][];
    if (at >= 0) {
      queue = current.queue.slice();
      queue[at] = wake.text;
      queueAttachments = aligned;
    } else {
      queue = [...current.queue, wake.text];
      queueAttachments = [...aligned, []];
    }
    // No clearSendBookkeeping: a wake is not the person's intent. It must not lift a
    // Stop's drain guard (`haltDrain`) or reset continue counters.
    const inFlight =
      host.activeTurns.has(thread.id) ||
      host.startingTurns.has(thread.id) ||
      current.status === 'running';
    // The person's Stop parks the parent, also while the stopped turn is still unwinding
    // or its queue waits for a slot: the wake waits in its queue for their next message.
    // A crash stop is not theirs; that wake still runs (`crashStrandedWake`).
    const parked = (current.status === 'stopped' && current.stop?.kind === 'stop') || host.haltDrain.has(thread.id);
    const queuePerson = packQueuePerson(alignQueuePerson(queue.length, current.queuePerson?.slice(0, current.queue.length)));
    const patch: Partial<Thread> = { queue, queueAttachments, queuePerson, queuedWake: wake };
    if (!inFlight && !parked) patch.status = 'queued';
    const pid = current.agentPid;
    if (typeof pid === 'number' && pid > 0 && !host.pidAlive(pid)) {
      patch.agentPid = null;
    }
    updateThread(thread.id, patch);
    host.emit({ type: 'queue_changed', threadId: thread.id, queue });
    if (!inFlight && !parked) {
      host.emit({ type: 'status_changed', threadId: thread.id, status: 'queued' });
    }
    if (thisProcessShouldDrainAgentQueues() && !parked) {
      host.armDrain(thread.id);
    }
    return host.requireThread(thread.id);
  });
}
