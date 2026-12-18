import type { Thread } from '@sideboard-ai/core';
import { prNonOwnerIds } from './home-board';

/**
 * Chats whose workspace's pull request belongs to a sibling chat
 * (`prNonOwnerIds`): failing CI marks only the owner failed, so it is one
 * Needs you row and one red chat per workspace (docs/system/attention.md).
 * Set from the live thread list before React renders it (`App` commitThreadLists).
 */
let nonOwners: ReadonlySet<string> = new Set();

export function setPrOwnerChats(threads: readonly Thread[]): void {
  nonOwners = prNonOwnerIds(threads);
}

/** False when a sibling chat speaks for this chat's pull request. */
export function isPrOwnerChat(id: string): boolean {
  return !nonOwners.has(id);
}
