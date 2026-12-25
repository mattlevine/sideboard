/** CLIs the ACP adapter can launch. One kind (`acp`); which CLI is this id. */
export const ACP_HARNESS_ID_VALUES = ['copilot', 'antigravity'] as const;
/** CLI the ACP adapter launches: Copilot CLI or Antigravity CLI. */
export type AcpHarnessId = (typeof ACP_HARNESS_ID_VALUES)[number];

/**
 * Harnesses Sideboard no longer launches. A chat that ran on one keeps the id,
 * so its history stays labelled and it never moves to another CLI unasked.
 */
export const RETIRED_ACP_HARNESS_ID_VALUES = ['gemini'] as const;
export type RetiredAcpHarnessId = (typeof RETIRED_ACP_HARNESS_ID_VALUES)[number];

/** What a chat on disk may name: a launchable harness or a retired one. */
export type StoredAcpHarnessId = AcpHarnessId | RetiredAcpHarnessId;

export function isAcpHarnessId(value: unknown): value is AcpHarnessId {
  return (ACP_HARNESS_ID_VALUES as readonly unknown[]).includes(value);
}

export function isRetiredAcpHarnessId(value: unknown): value is RetiredAcpHarnessId {
  return (RETIRED_ACP_HARNESS_ID_VALUES as readonly unknown[]).includes(value);
}

export function isStoredAcpHarnessId(value: unknown): value is StoredAcpHarnessId {
  return isAcpHarnessId(value) || isRetiredAcpHarnessId(value);
}

/** A chat that ran on a retired harness: readable, but no more turns. */
export function isRetiredHarnessChat(chat: {
  agent?: string | null;
  acpHarness?: string | null;
}): boolean {
  return chat.agent === 'acp' && isRetiredAcpHarnessId(chat.acpHarness);
}
