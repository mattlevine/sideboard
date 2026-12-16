import type { CreateFromSelection } from '../components/CreateFromPicker';

/** What New workspace says after Where: Cloud. A finished create is a notice, not an error. */
export type CloudCreateOutcome = { ok: true; notice: string } | { ok: false; error: string };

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
  attachments: number;
}): Promise<CloudCreateOutcome> {
  const { selection } = input;
  // The host starts only from a pushed branch (starting from a PR is S2c's Fork to cloud), so a PR starts from its head branch.
  if (selection?.kind === 'pr' && !selection.headRefName) return { ok: false, error: 'A cloud workspace starts from a pushed branch. Pick the PR’s branch instead.' };
  const branch = selection?.kind === 'pr' ? selection.headRefName! : selection?.kind === 'branch' ? selection.ref : null;
  try {
    const made = await window.sideboard.createCloudWorkspace({
      repoPath: input.repoPath,
      sourceType: selection?.kind === 'ticket' ? 'ticket' : 'branch',
      sourceRef: selection?.kind === 'ticket' ? selection.ref : (branch ?? 'default'),
      ...(selection && 'title' in selection && selection.title ? { title: selection.title } : {}),
      ...(input.prompt.trim() ? { prompt: input.prompt.trim() } : {}),
      agent: input.agent,
      attachments: input.attachments,
    });
    return made.ok ? { ok: true, notice: made.note ? `${CLOUD_CREATED_NOTICE} ${made.note}` : CLOUD_CREATED_NOTICE } : { ok: false, error: made.reason };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
