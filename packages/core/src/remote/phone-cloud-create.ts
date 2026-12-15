import { createWorkspaceInCloud } from '../cloud/cloud-create.js';
import { cloudSpecFor } from '../mcp/create-cloud-workspace.js';
import type { PhoneControlReply } from './phone-chats.js';

/**
 * The phone's New workspace with Where: Cloud (docs/system/self-hosted-cloud.md
 * §9.4): the Mac's cloud client creates it on the cloud host. Only the
 * project, repo, branch and title go (§18.6).
 */
export async function createCloudFromPhone(cmd: { repoPath: string; sourceType?: 'branch' | 'pr' | 'ticket'; sourceRef?: string; title?: string }): Promise<PhoneControlReply> {
  const built = await cloudSpecFor({ repoPath: cmd.repoPath, sourceType: cmd.sourceType ?? 'branch', sourceRef: cmd.sourceRef ?? 'default', ...(cmd.title ? { title: cmd.title } : {}) });
  const made = built.ok ? await createWorkspaceInCloud(built.spec) : { ok: false as const, reason: built.text };
  return made.ok ? { op: 'cloud-created', workspaceId: made.workspaceId } : { op: 'error', message: made.reason };
}
