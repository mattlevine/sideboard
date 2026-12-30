/**
 * The one switch both kinds of automation show
 * (docs/system/cloud-automations-prompts.md). Off by default. No Node here.
 */
export const CONTINUE_IN_CLOUD_LABEL = 'Continue in cloud when the Mac is closed';

/**
 * Whether this Mac's record says the person has it on: they approved it and have
 * not stopped it since. A command approval made before the switch existed is one,
 * so it reads as on.
 *
 * **For display only.** It takes the record as written and checks neither the
 * app's seal nor the signature. Never send, or decide what the cloud may run, on
 * its word: that takes `cloudApprovalSealMatches` on the record's `seal`, then
 * `verifyGrant` or `verifyPromptSpec`.
 */
export const isCloudSwitchOn = (record: { approval: unknown; removed: boolean } | null | undefined): boolean =>
  Boolean(record?.approval) && !record!.removed;
