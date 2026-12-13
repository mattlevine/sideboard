/** Recent prompt `sendId`s per chat. A phone retries with the same id when the `received` ack was lost. */
const taken = new Map<string, string[]>();
const KEEP_PER_CHAT = 20;

/** True the first time this chat sees `sendId`; false for a retry of a prompt this Mac already has. */
export function takePhoneSendId(chatId: string, sendId: string): boolean {
  const ids = taken.get(chatId) ?? [];
  if (ids.includes(sendId)) return false;
  ids.push(sendId);
  if (ids.length > KEEP_PER_CHAT) ids.shift();
  taken.set(chatId, ids);
  return true;
}
