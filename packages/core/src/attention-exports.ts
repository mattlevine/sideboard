/** One attention state per chat, its notes, and the shared seen marks (docs/system/attention.md). */
export * from './board/attention.js';
export * from './board/attention-notes.js';
export * from './store/chat-seen.js';
export { liveAttentionStates, pushKindFor, startAttentionWatch } from './remote/phone-push-watch.js';
export { worktreeDisplayLabelForGroup } from './git/worktree-labels.js';
