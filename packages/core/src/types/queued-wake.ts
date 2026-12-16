/**
 * Child → parent news folded into one queued prompt on the parent
 * (`orchestrator/queued-wake.ts`). Stored on the parent as `Thread.queuedWake`
 * next to `queue`; `text` is the exact queue item it renders to, so an edit,
 * removal, or start of that item lets go of the record.
 */

/** What a child reported. Turn ends come from `ChildTurnWakes`; the rest from `notify_orchestrator` / `ask_user`. */
export type WakeKind = 'completed' | 'failed' | 'canceled' | 'blocked' | 'input-required';

/** One notice from one child, as a sender hands it to `send`. */
export type WakeNotice = {
  childId: string;
  /** `child worktree [X](sideboard://chat/…)` (with `(via …)`), computed by the sender. */
  label: string;
  kind: WakeKind;
  /** One line: the child's message, its last reply line, or its error. */
  text: string;
  /** The full prompt this notice used before coalescing; sent verbatim when it is the only news. */
  prompt?: string;
  /** Digest event this notice reports (turn ends), so a digest that delivered it drops it. */
  eventId?: string | null;
  /** ISO time of the notice. */
  at: string;
};

/** One child's folded news. */
export type QueuedWakeChild = {
  childId: string;
  label: string;
  /** Notices folded into this entry. */
  count: number;
  /** Turn ends among them. */
  turns: number;
  latest: { kind: WakeKind; text: string; at: string };
  /** Earlier blocked / input-required messages (oldest first, newest few), so nothing the child wrote is lost. */
  earlier: string[];
  /** Messages dropped from `earlier` past its cap. */
  dropped: number;
  eventIds: string[];
  /** Verbatim prompt when this is the only notice. */
  prompt?: string;
  /** A notice folded here may interrupt the parent's running turn (`wakeFollowUp`). */
  interrupt?: boolean;
};

export type QueuedWake = {
  /** The queue item this record renders to. */
  text: string;
  children: QueuedWakeChild[];
};
