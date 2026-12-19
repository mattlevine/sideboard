/** One attention state per chat, its notes, the shared seen marks, and the side column ledger (docs/system/attention.md). */
export * from './board/attention.js';
export * from './board/attention-notes.js';
export * from './store/chat-seen.js';
export * from './store/right-pane-ledger.js';
export { createAttentionTracker, liveAttentionStates, liveCiAlerts, pushKindFor, startAttentionWatch } from './remote/phone-push-watch.js';
export { worktreeDisplayLabelForGroup } from './git/worktree-labels.js';
