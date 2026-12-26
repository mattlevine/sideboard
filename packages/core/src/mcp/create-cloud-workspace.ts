import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AgentRpcClient } from '../agent-rpc/client.js';
import { parseRemoteRepo } from '../git/remote-forge.js';
import type { CloudCreateResult } from '../cloud/cloud-create.js';
import type { CloudAsker } from '../cloud/cloud-asker.js';

const run = promisify(execFile);

/**
 * `create_workspace host: "cloud"` (docs/system/self-hosted-cloud.md §9.4).
 * The tool stays where it is (stdio MCP is legacy); the capability is the
 * desktop's agent-RPC method `cloud.createWorkspace`, which holds the cloud
 * client and checks that this Mac approved a cloud host. What goes to the cloud host is the
 * project, the GitHub repo and the branch or PR, and the title: no local
 * file, transcript or env (T12d).
 */
export type CloudSource = { repoPath: string; sourceType: 'branch' | 'pr' | 'ticket'; sourceRef: string; title?: string };

/** The spec for a cloud create, from a registered project's GitHub origin. Only these fields leave this Mac. */
export async function cloudSpecFor(input: CloudSource): Promise<{ ok: true; spec: Record<string, unknown> } | { ok: false; text: string }> {
  if (input.sourceType === 'ticket') return { ok: false, text: 'A cloud workspace starts from a pushed branch, not a ticket. Push a branch first.' };
  let remote = '';
  try {
    remote = (await run('git', ['-C', input.repoPath, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: 10_000 })).stdout.trim();
  } catch {
    return { ok: false, text: 'This project has no origin remote; a cloud workspace clones from GitHub.' };
  }
  const repo = parseRemoteRepo(remote);
  if (!repo || repo.forge !== 'github') return { ok: false, text: 'Cloud workspaces clone from GitHub; this project’s origin is elsewhere.' };
  const pr = input.sourceType === 'pr' ? Number(/(\d+)\s*$/.exec(input.sourceRef)?.[1] ?? NaN) : undefined;
  if (input.sourceType === 'pr' && !Number.isSafeInteger(pr)) return { ok: false, text: 'sourceRef must name the PR number.' };
  const branch = input.sourceType === 'branch' && input.sourceRef !== 'default' ? input.sourceRef : '';
  const spec = {
    project: input.repoPath,
    repo: repo.slug,
    branch,
    title: input.title ?? (input.sourceType === 'pr' ? `PR #${pr}` : branch || repo.slug),
    harness: 'claude',
    ...(pr ? { pr } : {}),
  };
  return { ok: true, spec };
}

/** `asker`: what the calling process is. The desktop decides who that makes it (§26.8). */
export async function createCloudWorkspaceFromTool(input: CloudSource, asker: CloudAsker = {}): Promise<{ ok: boolean; text: string }> {
  const built = await cloudSpecFor(input);
  if (!built.ok) return built;
  const spec = built.spec;
  let client: AgentRpcClient;
  try {
    client = new AgentRpcClient();
  } catch {
    return { ok: false, text: 'Sideboard desktop is not running; it holds the connection to your cloud host.' };
  }
  try {
    const result = (await client.call('cloud.createWorkspace', { ...spec, asker })) as CloudCreateResult;
    return result.ok ? { ok: true, text: JSON.stringify({ ok: true, host: 'cloud', workspaceId: result.workspaceId, ...(result.note ? { note: result.note } : {}) }) } : { ok: false, text: result.reason };
  } finally {
    client.close?.();
  }
}
