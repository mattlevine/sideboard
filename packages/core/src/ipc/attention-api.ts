/** Desktop IPC for seen marks, notification clicks, and the side column ledger (desktop `attention-main.ts`). */
export interface AttentionIpc {
  /** When the person last saw each chat (store/chat-seen.ts), by chat id. */
  getChatSeen(): Promise<Record<string, string>>;
  markChatSeen(id: string, at: string): Promise<boolean>;
  markChatUnseen(id: string): Promise<boolean>;
  /** One-time import of the desktop's older localStorage marks. */
  importChatSeen(map: Record<string, string>): Promise<number>;
  /** Per-chat side column state (store/right-pane-ledger.ts), by chat id. */
  getRightPaneLedgers(): Promise<Record<string, unknown>>;
  setRightPaneLedger(threadId: string, ledger: unknown): Promise<void>;
  /** A desktop notification was clicked: call `takeOpenAttention` now. */
  onOpenAttention(listener: () => void): () => void;
  /** The clicked notification's destination (a chat, or Needs you when `chatId` is null), once. Null when none waits. */
  takeOpenAttention(): Promise<{ chatId: string | null } | null>;
}
