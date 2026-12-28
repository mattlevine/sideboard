/**
 * Child → parent news folded into one queued prompt on the parent
 * (`orchestrator/queued-wake.ts`). Stored on the parent as `Thread.queuedWake`
 * next to `queue`; `text` is the exact queue item it renders to, so an edit,
 * removal, or start of that item lets go of the record.
 */

/**
 * What a child reported. Turn ends and completion-check verdicts (`unmet`,
 * `met`) come from `ChildTurnWakes`; the rest from `notify_orchestrator` / `ask_user`.
 */
export type WakeKind = 'completed' | 'failed' | 'canceled' | 'blocked' | 'report' | 'input-required' | 'unmet' | 'met';

/** One notice from one child, as a sender hands it to `send`. */
export type WakeNotice = {
  childId: string;
  /** `child worktree [X](sideboard://chat/…)` (with `(via …)`), computed by the sender. */
  label: string;
  kind: WakeKind;
  /** One line: the child's message, its last reply line, or its error. */
  text: string;
  /** Kept whole under the child's line when folded: its Done-when state, or the check's misses. */
  detail?: string;
  /** The full prompt this notice used before coalescing; sent verbatim when it is the only news. */
  prompt?: string;
  /** Digest event this notice reports (turn ends), so a digest that delivered it drops it. */
  eventId?: string | null;
  /**
   * What the notice is about, so a repeat folds and a different one does not. For `input-required`, the question
   * (`askWakeKey`): a digest that showed it, or an answer, drops it. For `unmet` / `met`, the PR and verdict time.
   */
  askKey?: string | null;
  /** ISO time the child's event happened. Folding orders by this, not by arrival. */
  at: string;
};

/** One folded notice. Pruning works per item, so news that was not delivered stays. */
export type WakeItem = {
  kind: WakeKind;
  text: string;
  at: string;
  eventId?: string;
  askKey?: string;
  detail?: string;
  prompt?: string;
};

/** One child's folded news. */
export type QueuedWakeChild = {
  childId: string;
  label: string;
  /** Notices folded into this entry, including repeats and items dropped past the cap. */
  notices: number;
  /** Oldest first by `at`. */
  items: WakeItem[];
  /** Items dropped past the cap, by kind group. */
  dropped: { turns: number; messages: number };
};

export type QueuedWake = {
  /** Stable for this wake. (Older builds bound a deferred interrupt to it: `SteerRequest.wakeId`.) */
  id: string;
  /** The queue item this record renders to. */
  text: string;
  children: QueuedWakeChild[];
};
