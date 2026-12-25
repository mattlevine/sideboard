import type { CreateFromSelection } from '../components/CreateFromPicker';

/** What New workspace says after Where: Cloud. A finished create is a notice, not an error. */
export type CloudCreateOutcome = { ok: true; notice: string } | { ok: false; error: string };

export const CLOUD_NO_PLAN = 'Plan mode does not run in the cloud yet. Turn Plan off to create there, or create on this Mac.';

export const CLOUD_CREATED_NOTICE = 'Created in your cloud. It shows under Cloud workspaces in Needs you, and stops when idle.';

/**
 * Where: Cloud (docs/system/self-hosted-cloud.md §9.4): a new workspace on the
 * cloud host from a pushed branch (a PR's head branch for a PR). Nothing local goes with it (§18.6). The
 * draft does: the prompt as the first send, the agent as the harness.
 * Attachments are refused by the host side, not dropped.
 */
export async function createInCloud(input: {
  repoPath: string;
  selection: CreateFromSelection | null;
  prompt: string;
  agent: string;
  /** Which ACP harness when `agent` is `acp`. */
  acpHarness?: string | null;
  attachments: number;
  /** Plan mode: the cloud harness runs without it, so a cloud create refuses rather than drop it. */
  planMode?: boolean;
  /** The dialog's autonomy, as a create on this Mac would use it. */
  autonomy?: 'default' | 'full';
}): Promise<CloudCreateOutcome> {
  const { selection } = input;
  if (input.planMode) return { ok: false, error: CLOUD_NO_PLAN };
  // The host starts only from a pushed branch (starting from a PR is S2c's Fork to cloud), so a PR starts from its head branch.
  // A fork PR's head branch is on the fork: the same name on this repo (often `main`) is other code, so it never starts.
  if (selection?.kind === 'pr' && selection.isCrossRepository) return { ok: false, error: 'This PR comes from a fork, and its branch is not on your repo. A cloud workspace starts from a branch pushed to your repo.' };
  if (selection?.kind === 'pr' && (!selection.headRefName || selection.isCrossRepository !== false)) return { ok: false, error: 'A cloud workspace starts from a pushed branch. Pick the PR’s branch instead.' };
  const branch = selection?.kind === 'pr' ? selection.headRefName! : selection?.kind === 'branch' ? selection.ref : null;
  try {
    const made = await window.sideboard.createCloudWorkspace({
      repoPath: input.repoPath,
      sourceType: selection?.kind === 'ticket' ? 'ticket' : 'branch',
      sourceRef: selection?.kind === 'ticket' ? selection.ref : (branch ?? 'default'),
      ...(selection && 'title' in selection && selection.title ? { title: selection.title } : {}),
      ...(input.prompt.trim() ? { prompt: input.prompt.trim() } : {}),
      agent: input.agent,
      ...(input.agent === 'acp' && input.acpHarness ? { acpHarness: input.acpHarness } : {}),
      ...(input.autonomy ? { autonomy: input.autonomy } : {}),
      attachments: input.attachments,
    });
    return made.ok ? { ok: true, notice: made.note ? `${CLOUD_CREATED_NOTICE} ${made.note}` : CLOUD_CREATED_NOTICE } : { ok: false, error: made.reason };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
