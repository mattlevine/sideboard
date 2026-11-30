import {
  linearGraphql,
  listLinearTeams,
  resolveLinearProjectId,
  resolveLinearTeam,
  type LinearProjectRef,
} from './linear.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INITIATIVES_QUERY = `
query SideboardInitiatives($first: Int!, $after: String) {
  initiatives(first: $first, after: $after) {
    nodes { id name url status targetDate }
    pageInfo { hasNextPage endCursor }
  }
}
`;

const INITIATIVE_CREATE = `
mutation SideboardInitiativeCreate($input: InitiativeCreateInput!) {
  initiativeCreate(input: $input) {
    success
    initiative { id name url status description targetDate color owner { id name } }
  }
}
`;

const PROJECT_CREATE = `
mutation SideboardProjectCreate($input: ProjectCreateInput!) {
  projectCreate(input: $input) {
    success
    project { id name slugId url description startDate targetDate }
  }
}
`;

const INITIATIVE_TO_PROJECT_CREATE = `
mutation SideboardInitiativeToProjectCreate($input: InitiativeToProjectCreateInput!) {
  initiativeToProjectCreate(input: $input) {
    success
  }
}
`;

const PROJECT_MILESTONE_CREATE = `
mutation SideboardProjectMilestoneCreate($input: ProjectMilestoneCreateInput!) {
  projectMilestoneCreate(input: $input) {
    success
    projectMilestone { id name description targetDate project { id name } }
  }
}
`;


export interface LinearInitiativeRef {
  id: string;
  name: string;
  url?: string;
  status?: string;
  targetDate?: string;
}

export interface LinearInitiative extends LinearInitiativeRef {
  description?: string;
  color?: string;
  owner?: { id: string; name: string };
}

export interface LinearProjectCreated extends LinearProjectRef {
  url?: string;
  description?: string;
  startDate?: string;
  targetDate?: string;
  initiativeId?: string;
}

export interface LinearProjectMilestone {
  id: string;
  name: string;
  description?: string;
  targetDate?: string;
  project?: { id: string; name: string };
}

const INITIATIVE_STATUSES = new Set([
  'proposed',
  'planned',
  'active',
  'completed',
  'canceled',
]);

function normalizeLinearTimelessDate(value: string | undefined, field: string): string | undefined {
  const s = value?.trim();
  if (!s) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error(`Linear ${field} must be YYYY-MM-DD`);
  }
  return s;
}

function normalizeLinearInitiativeStatus(status: string | undefined): string | undefined {
  const s = status?.trim();
  if (!s) return undefined;
  const lower = s.toLowerCase();
  if (!INITIATIVE_STATUSES.has(lower)) {
    throw new Error(
      `Linear initiative status must be one of Proposed, Planned, Active, Completed, Canceled (got ${status})`,
    );
  }
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function resolveLinearInitiative(
  initiatives: LinearInitiativeRef[],
  initiative: string,
): LinearInitiativeRef {
  const s = initiative.trim();
  if (!s) throw new Error('Linear initiative is required (id or name from linear_list_initiatives)');
  const lower = s.toLowerCase();
  const found =
    initiatives.find((x) => x.id === s) ||
    initiatives.find((x) => x.name.toLowerCase() === lower);
  if (!found) {
    const available =
      initiatives.map((x) => x.name).filter(Boolean).slice(0, 20).join(', ') || '(none)';
    throw new Error(`Linear initiative not found: ${initiative}. Available: ${available}`);
  }
  return found;
}


export async function listLinearInitiatives(opts?: {
  apiKey?: string | null;
}): Promise<LinearInitiativeRef[]> {
  const out: LinearInitiativeRef[] = [];
  let after: string | undefined;
  for (let page = 0; page < 4; page++) {
    const json = await linearGraphql<{
      initiatives?: {
        nodes?: Array<{
          id?: string;
          name?: string;
          url?: string;
          status?: string;
          targetDate?: string | null;
        }>;
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      };
    }>(INITIATIVES_QUERY, { first: 50, ...(after ? { after } : {}) }, opts);
    for (const node of json.initiatives?.nodes ?? []) {
      const id = String(node.id ?? '').trim();
      if (!id) continue;
      out.push({
        id,
        name: String(node.name ?? ''),
        ...(node.url ? { url: String(node.url) } : {}),
        ...(node.status ? { status: String(node.status) } : {}),
        ...(node.targetDate ? { targetDate: String(node.targetDate) } : {}),
      });
    }
    const pageInfo = json.initiatives?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }
  return out;
}

async function resolveLinearInitiativeId(
  initiative: string,
  opts?: { apiKey?: string | null },
): Promise<string> {
  const s = initiative.trim();
  if (!s) throw new Error('Linear initiative is required (id or name from linear_list_initiatives)');
  if (UUID_RE.test(s)) return s;
  const listed = await listLinearInitiatives(opts);
  return resolveLinearInitiative(listed, s).id;
}

export async function createLinearInitiative(
  input: {
    name: string;
    description?: string;
    content?: string;
    status?: string;
    owner?: string | null;
    targetDate?: string;
    color?: string;
  },
  opts?: { apiKey?: string | null },
): Promise<LinearInitiative> {
  const name = input.name.trim();
  if (!name) throw new Error('Linear initiative name is required');
  const mutationInput: Record<string, unknown> = { name };
  const description = input.description?.trim();
  if (description) mutationInput.description = description;
  const content = input.content?.trim();
  if (content) mutationInput.content = content;
  const status = normalizeLinearInitiativeStatus(input.status);
  if (status) mutationInput.status = status;
  const targetDate = normalizeLinearTimelessDate(input.targetDate, 'targetDate');
  if (targetDate) mutationInput.targetDate = targetDate;
  const color = input.color?.trim();
  if (color) mutationInput.color = color;
  if (input.owner !== undefined) {
    const owner = input.owner?.trim() || null;
    if (owner === 'me') {
      const { viewer } = await listLinearTeams(opts);
      mutationInput.ownerId = viewer.id;
    } else if (owner) {
      mutationInput.ownerId = owner;
    }
  }

  const json = await linearGraphql<{
    initiativeCreate?: {
      success?: boolean;
      initiative?: {
        id?: string;
        name?: string;
        url?: string;
        status?: string;
        description?: string | null;
        targetDate?: string | null;
        color?: string | null;
        owner?: { id?: string; name?: string } | null;
      } | null;
    };
  }>(INITIATIVE_CREATE, { input: mutationInput }, opts);
  const created = json.initiativeCreate?.initiative;
  if (!json.initiativeCreate?.success || !created?.id) {
    throw new Error('Linear initiativeCreate failed');
  }
  return {
    id: String(created.id),
    name: String(created.name ?? name),
    ...(created.url ? { url: String(created.url) } : {}),
    ...(created.status ? { status: String(created.status) } : {}),
    ...(created.description ? { description: String(created.description) } : {}),
    ...(created.targetDate ? { targetDate: String(created.targetDate) } : {}),
    ...(created.color ? { color: String(created.color) } : {}),
    ...(created.owner?.id
      ? { owner: { id: String(created.owner.id), name: String(created.owner.name ?? '') } }
      : {}),
  };
}

export async function createLinearProject(
  input: {
    name: string;
    /** One team id/key/name, or several. At least one is required. */
    team?: string;
    teams?: string[];
    description?: string;
    content?: string;
    lead?: string | null;
    startDate?: string;
    targetDate?: string;
    /** Optional initiative id or name to link after create. */
    initiative?: string;
  },
  opts?: { apiKey?: string | null },
): Promise<LinearProjectCreated> {
  const name = input.name.trim();
  if (!name) throw new Error('Linear project name is required');
  const teamRefs = [
    ...(input.teams ?? []),
    ...(input.team ? [input.team] : []),
  ]
    .map((t) => t.trim())
    .filter(Boolean);
  if (teamRefs.length === 0) {
    throw new Error('Linear project needs at least one team (id, key, or name from linear_list_teams)');
  }
  const { viewer, teams } = await listLinearTeams(opts);
  const teamIds = [...new Set(teamRefs.map((ref) => resolveLinearTeam(teams, ref).id))];
  const mutationInput: Record<string, unknown> = { name, teamIds };
  const description = input.description?.trim();
  if (description) mutationInput.description = description;
  const content = input.content?.trim();
  if (content) mutationInput.content = content;
  const startDate = normalizeLinearTimelessDate(input.startDate, 'startDate');
  if (startDate) mutationInput.startDate = startDate;
  const targetDate = normalizeLinearTimelessDate(input.targetDate, 'targetDate');
  if (targetDate) mutationInput.targetDate = targetDate;
  if (input.lead !== undefined) {
    const lead = input.lead?.trim() || null;
    if (lead === 'me') mutationInput.leadId = viewer.id;
    else if (lead) mutationInput.leadId = lead;
  }

  const json = await linearGraphql<{
    projectCreate?: {
      success?: boolean;
      project?: {
        id?: string;
        name?: string;
        slugId?: string;
        url?: string;
        description?: string | null;
        startDate?: string | null;
        targetDate?: string | null;
      } | null;
    };
  }>(PROJECT_CREATE, { input: mutationInput }, opts);
  const created = json.projectCreate?.project;
  if (!json.projectCreate?.success || !created?.id) {
    throw new Error('Linear projectCreate failed');
  }
  const project: LinearProjectCreated = {
    id: String(created.id),
    name: String(created.name ?? name),
    ...(created.slugId ? { slugId: String(created.slugId) } : {}),
    ...(created.url ? { url: String(created.url) } : {}),
    ...(created.description ? { description: String(created.description) } : {}),
    ...(created.startDate ? { startDate: String(created.startDate) } : {}),
    ...(created.targetDate ? { targetDate: String(created.targetDate) } : {}),
  };

  const initiativeRef = input.initiative?.trim();
  if (initiativeRef) {
    const initiativeId = await resolveLinearInitiativeId(initiativeRef, opts);
    const link = await linearGraphql<{
      initiativeToProjectCreate?: { success?: boolean };
    }>(
      INITIATIVE_TO_PROJECT_CREATE,
      { input: { initiativeId, projectId: project.id } },
      opts,
    );
    if (!link.initiativeToProjectCreate?.success) {
      throw new Error(
        `Linear project created (${project.id}) but linking initiative ${initiativeRef} failed`,
      );
    }
    project.initiativeId = initiativeId;
  }
  return project;
}

export async function createLinearProjectMilestone(
  input: {
    project: string;
    name: string;
    description?: string;
    targetDate?: string;
  },
  opts?: { apiKey?: string | null },
): Promise<LinearProjectMilestone> {
  const name = input.name.trim();
  if (!name) throw new Error('Linear milestone name is required');
  const projectId = await resolveLinearProjectId(input.project, opts);
  if (!projectId) throw new Error('Linear project is required (name, id, or slug from linear_list_projects)');
  const mutationInput: Record<string, unknown> = { projectId, name };
  const description = input.description?.trim();
  if (description) mutationInput.description = description;
  const targetDate = normalizeLinearTimelessDate(input.targetDate, 'targetDate');
  if (targetDate) mutationInput.targetDate = targetDate;

  const json = await linearGraphql<{
    projectMilestoneCreate?: {
      success?: boolean;
      projectMilestone?: {
        id?: string;
        name?: string;
        description?: string | null;
        targetDate?: string | null;
        project?: { id?: string; name?: string } | null;
      } | null;
    };
  }>(PROJECT_MILESTONE_CREATE, { input: mutationInput }, opts);
  const created = json.projectMilestoneCreate?.projectMilestone;
  if (!json.projectMilestoneCreate?.success || !created?.id) {
    throw new Error('Linear projectMilestoneCreate failed');
  }
  return {
    id: String(created.id),
    name: String(created.name ?? name),
    ...(created.description ? { description: String(created.description) } : {}),
    ...(created.targetDate ? { targetDate: String(created.targetDate) } : {}),
    ...(created.project?.id
      ? { project: { id: String(created.project.id), name: String(created.project.name ?? '') } }
      : {}),
  };
}

