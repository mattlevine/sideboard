/**
 * The one workspace a prompt automation keeps in the cloud
 * (docs/system/cloud-automations-prompts.md): found, made, or taken away. It is
 * of kind `automation`: with a project a checkout of it, without one a shell
 * and no repository. It is made with `promptAutomation`, which limits what a
 * turn there may do (takeoverLimits).
 */
import { GLOBAL_WORKSPACE_ID } from '../../store/orchestrator-thread.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { isSealedRun } from '../automation/run-uses.js';
import type { PromptAutomationRef, WorkspaceKind } from '../workspace/wire.js';
import type { CloudHost } from './cloud-host.js';
import { hashName } from './host-mirror-store.js';
import { poolOf } from './host-takeover.js';
import type { WorkspaceRow } from './machine-registry.js';
import { requestArchive } from './pool-archive.js';
import { heldProjectPath } from './project-ids.js';

/** The workspaces made for one automation that are not gone or going. */
export function workspacesOf(host: CloudHost, automationId: string): WorkspaceRow[] {
  return host.machines.all().filter((r) => r.promptAutomation?.id === automationId && r.state !== 'archived' && !r.archiving);
}

/**
 * Take a workspace out of use. One that has chats is archived, so a Mac keeps a
 * copy before anything is deleted; one that never had any is deleted at once.
 */
export async function retireWorkspace(host: CloudHost, workspaceId: string): Promise<void> {
  const attached = poolOf(host);
  if (!attached) return;
  const { pool, workspaces } = attached;
  if (Object.keys(workspaces.rows[workspaceId]?.chats ?? {}).length > 0) {
    requestArchive(pool, workspaceId);
    return;
  }
  await pool.destroyWorkspace(workspaceId, 'its automation no longer uses it');
  workspaces.journalRow(workspaceId, { final: true }, 'archived');
}

/** The one place a spec's workspace kind and repository are chosen. */
export function workspaceShape(spec: PromptAutomationSpec): { kind: WorkspaceKind; repo: string; projectId: string | null } {
  return { kind: 'automation', repo: spec.project?.repo ?? '', projectId: spec.project?.projectId ?? null };
}

const refOf = ({ id, project, uses }: PromptAutomationSpec): PromptAutomationRef => ({
  id,
  macPath: project?.path ?? null,
  sealed: isSealedRun({ network: uses.network }),
  ...(uses.network.mode === 'sealed' ? { hosts: uses.network.hosts } : {}),
});

/** Whether a workspace is of the project this spec names, or of none where it names none. */
export function isProjectOf(row: WorkspaceRow, spec: PromptAutomationSpec): boolean {
  const { projectId } = workspaceShape(spec);
  return projectId ? row.project === projectId || hashName(row.project) === projectId : row.project === GLOBAL_WORKSPACE_ID;
}

/** Whether this workspace is one this spec's run may be in: its project, its network and its agent. */
export function isRunOf(row: WorkspaceRow, spec: PromptAutomationSpec): boolean {
  const made = row.promptAutomation;
  const asked = refOf(spec);
  return (
    made?.id === asked.id &&
    isProjectOf(row, spec) &&
    made.sealed === asked.sealed &&
    JSON.stringify(made.hosts ?? null) === JSON.stringify(asked.hosts ?? null) &&
    row.harness === spec.agent
  );
}

/** Whether a kept workspace is still the one this spec describes, on this release. */
function fits(row: WorkspaceRow, spec: PromptAutomationSpec, image: string): boolean {
  const { kind, repo } = workspaceShape(spec);
  return (
    isRunOf(row, spec) &&
    row.state !== 'failed' &&
    row.kind === kind &&
    row.repo === repo &&
    row.promptAutomation?.macPath === refOf(spec).macPath &&
    row.image === image &&
    (spec.autonomy === null || row.autonomy === spec.autonomy)
  );
}

export type RunWorkspace = { workspaceId: string; fresh: boolean };

/**
 * The workspace this firing runs in. `waitAgain` is asked between tries of a
 * create whose answer was lost, and throws once the firing may not go on.
 */
export async function runWorkspace(host: CloudHost, spec: PromptAutomationSpec, run: string, waitAgain: () => Promise<void>): Promise<RunWorkspace> {
  const attached = poolOf(host);
  if (!attached) throw new Error('your cloud host runs no cloud workspaces');
  const { pool } = attached;
  const mine = workspacesOf(host, spec.id);
  const usable = mine.filter((r) => fits(r, spec, pool.config.image));
  const kept = usable.find((r) => r.machineId);
  // A create whose answer never came keeps its id: the same one asks the provider about it first.
  const unconfirmed = kept ? undefined : usable.find((r) => !r.machineId);
  for (const row of mine) if (row !== kept && row !== unconfirmed) await retireWorkspace(host, row.workspaceId);
  if (kept) return { workspaceId: kept.workspaceId, fresh: false };

  const opId = unconfirmed?.createOpId ?? `pa-${run.replace(/^cloud-/, '').slice(0, 24)}`;
  const { kind, repo, projectId } = workspaceShape(spec);
  for (;;) {
    const made = await pool.create(opId, {
      promptAutomation: refOf(spec),
      kind,
      project: projectId ? (heldProjectPath(host, projectId) ?? projectId) : GLOBAL_WORKSPACE_ID,
      ...(projectId ? { projectId } : {}),
      repo,
      branch: '',
      title: spec.name,
      harness: spec.agent,
      ...(spec.autonomy ? { autonomy: spec.autonomy } : {}),
      askedBy: 'person',
    });
    if (made.state === 'applied') return { workspaceId: String(made.outcome.workspaceId), fresh: true };
    if (made.state === 'refused') throw new Error(String(made.outcome.reason ?? 'your cloud workspace was not made'));
    await waitAgain();
  }
}
