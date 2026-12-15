import { createCloudFromDraft } from '../cloud/cloud-create.js';
import { cloudSpecFor } from '../mcp/create-cloud-workspace.js';
import type { PhoneControlReply } from './phone-chats.js';

/**
 * The phone's New workspace with Where: Cloud (docs/system/self-hosted-cloud.md
 * §9.4): the Mac's cloud client creates it on the cloud host. Only the
 * project, repo, branch and title go (§18.6).
 */
export async function createCloudFromPhone(cmd: {
  repoPath: string;
  sourceType?: 'branch' | 'pr' | 'ticket';
  sourceRef?: string;
  title?: string;
  prompt?: string;
  agent?: string;
  files?: unknown[];
  links?: unknown[];
}): Promise<PhoneControlReply> {
  // The sheet's prompt and agent go with it; attachments are refused, never dropped (createCloudFromDraft).
  const made = await createCloudFromDraft(
    { ...(cmd.prompt ? { prompt: cmd.prompt } : {}), ...(cmd.agent ? { agent: cmd.agent } : {}), attachments: (cmd.files?.length ?? 0) + (cmd.links?.length ?? 0) },
    () => cloudSpecFor({ repoPath: cmd.repoPath, sourceType: cmd.sourceType ?? 'branch', sourceRef: cmd.sourceRef ?? 'default', ...(cmd.title ? { title: cmd.title } : {}) }),
  );
  return made.ok ? { op: 'cloud-created', workspaceId: made.workspaceId } : { op: 'error', message: made.reason };
}
