import { loadAppSettings } from '../store/app-settings.js';
import type { CloudWorkspaceSpec } from './client/client-flows.js';

/**
 * "Where: Cloud" (docs/system/self-hosted-cloud.md §9.4). The desktop owns the
 * cloud client (MacCloudAgent), so every path that creates a cloud workspace
 * from this Mac goes through it: the New workspace dialog over IPC, and the
 * Lead's `create_workspace host: "cloud"` over agent RPC (`cloud.createWorkspace`).
 * Behind Settings → Advanced → Cloud workspaces (preview) until S5.
 */

export type CloudCreateResult = { ok: true; workspaceId: string } | { ok: false; reason: string };
type Creator = (spec: CloudWorkspaceSpec) => Promise<CloudCreateResult>;

let creator: Creator | null = null;

/** The desktop registers its MacCloudAgent's create here. */
export function setCloudWorkspaceCreator(fn: Creator | null): void {
  creator = fn;
}

export function cloudWorkspacesEnabled(): boolean {
  return loadAppSettings().advanced?.cloudWorkspacesPreview === true;
}

const SPEC_KEYS = new Set(['project', 'repo', 'branch', 'title', 'harness', 'size', 'pr']);

/** Checked here, not in each caller: the payload holds only these fields, never local content (T12d). */
export function parseCloudSpec(raw: unknown): CloudWorkspaceSpec | string {
  if (!raw || typeof raw !== 'object') return 'missing workspace spec';
  const r = raw as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !SPEC_KEYS.has(k));
  if (extra.length > 0) return `unexpected fields: ${extra.join(', ')}`;
  const str = (k: string, max: number) => (typeof r[k] === 'string' && (r[k] as string).length <= max ? (r[k] as string) : null);
  const project = str('project', 1024);
  const repo = str('repo', 200);
  if (!project || repo === null || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return 'project and an owner/name repo are required';
  const harness = r.harness === 'codex' ? 'codex' : 'claude';
  const size = r.size === 'medium' || r.size === 'large' ? r.size : undefined;
  const pr = typeof r.pr === 'number' && Number.isSafeInteger(r.pr) && r.pr > 0 ? r.pr : undefined;
  return { project, repo, branch: str('branch', 250) || 'main', title: (str('title', 200) ?? '').trim() || repo, harness, ...(size ? { size } : {}), ...(pr ? { pr } : {}) };
}

export async function createWorkspaceInCloud(raw: unknown): Promise<CloudCreateResult> {
  if (!cloudWorkspacesEnabled()) return { ok: false, reason: 'Cloud workspaces are off. Turn on Settings → Advanced → Cloud workspaces (preview).' };
  const spec = parseCloudSpec(raw);
  if (typeof spec === 'string') return { ok: false, reason: spec };
  if (!creator) return { ok: false, reason: 'No cloud host on this Mac. Run sideboard cloud deploy --workspaces.' };
  return creator(spec);
}
