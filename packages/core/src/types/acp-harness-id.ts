/** CLIs the ACP adapter can launch. One kind (`acp`); which CLI is this id. */
export const ACP_HARNESS_ID_VALUES = ['gemini', 'copilot', 'antigravity'] as const;
/** CLI the ACP adapter launches: Gemini CLI, Copilot CLI, or Antigravity CLI. */
export type AcpHarnessId = (typeof ACP_HARNESS_ID_VALUES)[number];

export function isAcpHarnessId(value: unknown): value is AcpHarnessId {
  return (ACP_HARNESS_ID_VALUES as readonly unknown[]).includes(value);
}
