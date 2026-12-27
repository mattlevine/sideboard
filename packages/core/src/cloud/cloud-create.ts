import type { AskedBy } from './asked-by.js';
import { resolveNewThreadOptions } from '../store/app-settings.js';
import { cloudHarnessRefusal, CLOUD_HARNESSES, type CloudHarnessId } from './harnesses.js';
import type { Autonomy } from '../types/thread.js';
import type { CloudWorkspaceSpec } from './client/client-flows.js';
import { cloudHostApproved } from './mac-state.js';

/**
 * "Where: Cloud" (docs/system/self-hosted-cloud.md §9.4). The desktop owns the
 * cloud client (MacCloudAgent), so every path that creates a cloud workspace
 * from this Mac goes through it: the New workspace dialog over IPC, and the
 * Lead's `create_workspace host: "cloud"` over agent RPC (`cloud.createWorkspace`).
 * Offered only once this Mac approved a cloud host.
 */

/** What every cloud path says on a Mac with no approved host. */
export const NO_CLOUD_HOST = 'No approved cloud host on this Mac. Settings → Cloud says how to set one up.';

const PLAN_NEEDS_PROMPT = 'Plan mode goes with the first message. Add a prompt, or turn Plan off.';

export type CloudCreateResult = { ok: true; workspaceId: string; note?: string } | { ok: false; reason: string };
/** `lead`: the Lead chat that asked, when it is the verified Lead. */
type CreateOptions = { prompt?: string; autonomy?: Autonomy; planMode?: boolean; askedBy?: AskedBy; lead?: string };
type Creator = (spec: CloudWorkspaceSpec, opts: CreateOptions) => Promise<CloudCreateResult>;

let creator: Creator | null = null;

/** The desktop registers its MacCloudAgent's create here. */
export function setCloudWorkspaceCreator(fn: Creator | null): void {
  creator = fn;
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
  // Any harness may be named; one that has not shipped is refused with its reason (H0, harnesses.ts).
  const refusal = r.harness === undefined ? null : cloudHarnessRefusal(r.harness);
  if (refusal) return refusal;
  const harness: CloudHarnessId = r.harness === undefined ? 'claude' : (r.harness as CloudHarnessId);
  const size = r.size === 'medium' || r.size === 'large' ? r.size : undefined;
  const pr = typeof r.pr === 'number' && Number.isSafeInteger(r.pr) && r.pr > 0 ? r.pr : undefined;
  return { project, repo, branch: str('branch', 250) || 'main', title: (str('title', 200) ?? '').trim() || repo, harness, ...(size ? { size } : {}), ...(pr ? { pr } : {}) };
}

export async function createWorkspaceInCloud(raw: unknown, opts: CreateOptions = {}): Promise<CloudCreateResult> {
  if (!cloudHostApproved()) return { ok: false, reason: NO_CLOUD_HOST };
  const spec = parseCloudSpec(raw);
  if (typeof spec === 'string') return { ok: false, reason: spec };
  if (!creator) return { ok: false, reason: 'Sideboard desktop holds the connection to your cloud host. Open it and try again.' };
  const prompt = opts.prompt?.trim();
  // The mode this Mac would give the same new chat: the draft's, else the person's default. Never from `raw` (an agent's).
  const { autonomy } = resolveNewThreadOptions({ agent: CLOUD_HARNESSES[spec.harness].agent, autonomy: opts.autonomy });
  return creator(spec, { ...(prompt ? { prompt } : {}), autonomy, ...(opts.planMode ? { planMode: true } : {}), askedBy: opts.askedBy ?? 'unknown', ...(opts.askedBy === 'lead' && opts.lead ? { lead: opts.lead } : {}) });
}

/**
 * New workspace with Where: Cloud, from the desktop dialog or the phone's
 * sheet. Nothing in the draft is dropped: the prompt becomes the workspace's
 * first send and the agent its harness. What a cloud workspace cannot take is
 * refused with the reason, and the draft stays: attachments (files, images and
 * links stay on this Mac, §18.6) and an agent that does not run in the cloud yet (§27.3).
 */
export async function createCloudFromDraft(
  draft: { prompt?: string; agent?: string; acpHarness?: string; attachments?: number; autonomy?: Autonomy; planMode?: boolean },
  build: () => Promise<{ ok: true; spec: Record<string, unknown> } | { ok: false; text: string }>,
): Promise<CloudCreateResult> {
  // Plan mode is the first message's: with none there is nothing to carry it, and it is never dropped.
  if (draft.planMode && !draft.prompt?.trim()) return { ok: false, reason: PLAN_NEEDS_PROMPT };
  if ((draft.attachments ?? 0) > 0) return { ok: false, reason: 'Attachments stay on this Mac. Remove them to create in your cloud, or create on this Mac.' };
  const harness = draft.agent === 'acp' ? draft.acpHarness : draft.agent;
  if (draft.agent) {
    // ACP is two harnesses; a draft that does not say which has none to run.
    const refusal = draft.agent === 'acp' && !harness ? 'Pick Copilot CLI or Antigravity to create this in your cloud, or create on this Mac.' : cloudHarnessRefusal(harness);
    if (refusal) return { ok: false, reason: refusal };
  }
  const built = await build();
  if (!built.ok) return { ok: false, reason: built.text };
  return createWorkspaceInCloud({ ...built.spec, ...(harness ? { harness } : {}) }, { ...(draft.prompt ? { prompt: draft.prompt } : {}), ...(draft.autonomy ? { autonomy: draft.autonomy } : {}), ...(draft.planMode ? { planMode: true } : {}), askedBy: 'person' }); // the person's dialog or sheet
}
