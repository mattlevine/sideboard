/** One `note_orchestrator` note, stored on the recipient orchestrator (`orchestrator/peer-notes.ts`). */
export interface PeerNote {
  id: string;
  fromId: string;
  /** Sender's title when the note was sent (the link still works after a rename). */
  fromTitle: string;
  text: string;
  ts: string;
  /** Set when a turn reminder carried this note. Undelivered notes ride on the next turn. */
  deliveredAt?: string;
}
