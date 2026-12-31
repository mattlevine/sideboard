/**
 * The names in a person's connected Vercel and Supabase accounts
 * (docs/system/cloud-automations-mac.md), so the approval screen picks teams
 * and projects by name and nobody types an id. Read only, from the Mac, with
 * the connected token.
 */

export type AccountFetch = typeof fetch;

export interface VercelTeam {
  id: string;
  slug: string;
  name: string;
}
export interface AccountProject {
  id: string;
  name: string;
}

/** Past this, a team's list is cut and says so. */
const PAGES_MAX = 10;
const PAGE = 100;
const TIMEOUT_MS = 20_000;

/** Errors name the vendor and the status, never the token or what was asked. */
async function getJson(fetchImpl: AccountFetch, vendor: string, url: string, token: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error(`${vendor} could not be reached`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`${vendor} refused the connected token: connect it again in Settings → Connectors`);
  if (!res.ok) throw new Error(`${vendor} answered ${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new Error(`${vendor} sent an answer that could not be read`);
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

export async function vercelTeams(token: string, fetchImpl: AccountFetch = fetch): Promise<VercelTeam[]> {
  const body = (await getJson(fetchImpl, 'Vercel', `https://api.vercel.com/v2/teams?limit=${PAGE}`, token)) as { teams?: Array<{ id?: unknown; slug?: unknown; name?: unknown }> };
  return (body.teams ?? []).flatMap((team) => {
    const id = str(team.id);
    const slug = str(team.slug);
    return id && slug ? [{ id, slug, name: str(team.name) ?? slug }] : [];
  });
}

/** `more`: the list was cut. */
export async function vercelProjects(token: string, teamId: string, fetchImpl: AccountFetch = fetch): Promise<{ projects: AccountProject[]; more: boolean }> {
  const projects: AccountProject[] = [];
  let until: string | null = null;
  for (let page = 0; page < PAGES_MAX; page += 1) {
    const url = new URL('https://api.vercel.com/v9/projects');
    url.searchParams.set('teamId', teamId);
    url.searchParams.set('limit', String(PAGE));
    if (until) url.searchParams.set('until', until);
    const body = (await getJson(fetchImpl, 'Vercel', url.toString(), token)) as {
      projects?: Array<{ id?: unknown; name?: unknown }>;
      pagination?: { next?: unknown };
    };
    for (const project of body.projects ?? []) {
      const id = str(project.id);
      if (id) projects.push({ id, name: str(project.name) ?? id });
    }
    const next = body.pagination?.next;
    until = typeof next === 'number' || (typeof next === 'string' && next) ? String(next) : null;
    if (!until) return { projects, more: false };
  }
  return { projects, more: true };
}

export async function supabaseProjects(token: string, fetchImpl: AccountFetch = fetch): Promise<AccountProject[]> {
  const body = (await getJson(fetchImpl, 'Supabase', 'https://api.supabase.com/v1/projects', token)) as Array<{ id?: unknown; ref?: unknown; name?: unknown }>;
  return (Array.isArray(body) ? body : []).flatMap((project) => {
    const id = str(project.ref) ?? str(project.id);
    return id ? [{ id, name: str(project.name) ?? id }] : [];
  });
}
