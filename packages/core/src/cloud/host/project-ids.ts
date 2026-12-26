import type { CloudHost } from './cloud-host.js';
import { hashName } from './host-mirror-store.js';
import type { WorkspaceRow } from './machine-registry.js';

/**
 * A phone names a project by the mirror's id, a hash of its folder on the Mac
 * (docs/system/self-hosted-cloud.md §25.7, C11): the Mac sends no folder with
 * it. Keys, connectors, MCP servers and the MCP write policy are matched to a
 * workspace by folder, so the host looks for the folder among the ones those
 * already carry. Holding none, nothing is scoped to the project and the id
 * stands in; the folder is filled in once something carries it.
 */
export const isProjectId = (project: string): boolean => /^[0-9a-f]{32}$/.test(project);

export function heldProjectPath(host: CloudHost, id: string): string | null {
  const vault = host.locked ? null : host.store.vault();
  const held = [
    ...host.machines.all().map((m) => m.project),
    ...(vault?.items.map((i) => i.project) ?? []),
    ...Object.keys(vault?.mcp?.policy?.projects ?? {}),
    ...host.connectorItems.map((c) => c.project),
  ];
  return held.find((path) => path && hashName(path) === id) ?? null;
}

/** The workspace's row, with its folder if the host has learned it since the create. */
export function learnProject(host: CloudHost, row: WorkspaceRow): WorkspaceRow {
  if (!isProjectId(row.project)) return row;
  const path = heldProjectPath(host, row.project);
  return (path ? host.machines.update(row.workspaceId, { project: path }) : null) ?? row;
}
