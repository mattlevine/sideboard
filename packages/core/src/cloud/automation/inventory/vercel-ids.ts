/**
 * Where a job's Vercel team and project ids are, when its code does not spell
 * them: the link the Vercel CLI writes into a folder, which it reads itself.
 * Only the ids are taken, and the file is not sent.
 */
import { posix } from 'node:path';
import { readNamedFile } from '../named-files.js';

export const VERCEL_IDS = /\b(team_[A-Za-z0-9]{8,64}|prj_[A-Za-z0-9]{8,64})\b/g;
const TEAM = /^team_[A-Za-z0-9]{8,64}$/;
const PROJECT = /^prj_[A-Za-z0-9]{8,64}$/;
const LINK_BYTES_MAX = 64 * 1024;

export interface VercelLink {
  teamId: string | null;
  projects: string[];
  /** The link files read. */
  from: string[];
}

interface Linked {
  orgId?: unknown;
  projectId?: unknown;
  projects?: Array<{ id?: unknown; orgId?: unknown }>;
}

/** The links of exactly these folders; none is searched. Two teams are no team. */
export function linkedVercel(folders: readonly string[], rules: { home: string; privateDirs: readonly string[] }): VercelLink {
  const found: Array<{ team: unknown; project: unknown }> = [];
  const from: string[] = [];
  for (const folder of new Set(folders)) {
    for (const name of ['project.json', 'repo.json']) {
      const path = posix.join(folder, '.vercel', name);
      try {
        const { bytes } = readNamedFile(path, { home: rules.home, role: 'source', maxBytes: LINK_BYTES_MAX, privateDirs: rules.privateDirs });
        const link = JSON.parse(bytes.toString('utf8')) as Linked;
        found.push({ team: link.orgId, project: link.projectId });
        for (const p of Array.isArray(link.projects) ? link.projects : []) found.push({ team: p.orgId ?? link.orgId, project: p.id });
        from.push(path);
      } catch {
        // No link there.
      }
    }
  }
  const teams = [...new Set(found.flatMap((f) => (typeof f.team === 'string' && TEAM.test(f.team) ? [f.team] : [])))];
  const teamId = teams.length === 1 ? teams[0]! : null;
  const projects = found.flatMap((f) => (teamId && f.team === teamId && typeof f.project === 'string' && PROJECT.test(f.project) ? [f.project] : []));
  return { teamId, projects: [...new Set(projects)].sort(), from };
}
