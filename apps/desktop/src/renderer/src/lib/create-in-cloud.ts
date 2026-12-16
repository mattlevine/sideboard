import type { CreateFromSelection } from '../components/CreateFromPicker';

/** What New workspace says after Where: Cloud. A finished create is a notice, not an error. */
export type CloudCreateOutcome = { ok: true; notice: string } | { ok: false; error: string };

export const CLOUD_CREATED_NOTICE = 'Created in your cloud. It shows under Cloud workspaces in Needs you, and stops when idle.';

/**
 * Where: Cloud (docs/system/self-hosted-cloud.md §9.4): a new workspace on the
 * cloud host from the pushed branch. Nothing local goes with it (§18.6). The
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
  try {
    const made = await window.sideboard.createCloudWorkspace({
      repoPath: input.repoPath,
      sourceType: selection?.kind === 'pr' ? 'pr' : selection?.kind === 'ticket' ? 'ticket' : 'branch',
      sourceRef: selection ? selection.ref : 'default',
      ...(selection && 'title' in selection && selection.title ? { title: selection.title } : {}),
      ...(input.prompt.trim() ? { prompt: input.prompt.trim() } : {}),
      agent: input.agent,
      attachments: input.attachments,
    });
    return made.ok ? { ok: true, notice: CLOUD_CREATED_NOTICE } : { ok: false, error: made.reason };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
