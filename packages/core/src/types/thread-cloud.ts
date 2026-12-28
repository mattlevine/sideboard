/**
 * What the cloud is doing with a chat right now (`Thread.cloud`,
 * cloud/mac-chat-cloud.ts). A state of that one agent, never a second entry.
 * Written by the desktop's cloud client and never mirrored; absent or null when
 * the chat runs here, or its cloud copy is stopped or handed back with nothing
 * left to ask (a run-script request stays, marked `here`).
 */
export type ThreadCloud = {
  workspaceId: string;
  chatId: string;
  working?: true;
  /** What only the person can settle there. */
  waits?: 'question' | 'plan' | 'permission' | 'script' | 'return' | 'update';
  /** The work is back on this Mac and only the request is left: nothing says Cloud. */
  here?: true;
  reason?: string;
  /** When this state began (ISO). */
  at: string;
};
