/** F17 P3: the team and "all projects" a job names are settled from the connected account. All made up. */
import { describe, expect, it } from 'vitest';
import { supabaseProjects, vercelProjects, vercelTeams } from './account-lookup.js';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('the connected accounts', () => {
  it('lists teams and every page of a team’s projects', async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      asked.push(String(url));
      if (String(url).includes('/v2/teams')) return answer({ teams: [{ id: 'team_a', slug: 'garden', name: 'Garden' }] });
      return String(url).includes('until=')
        ? answer({ projects: [{ id: 'prj_2', name: 'two' }], pagination: { next: null } })
        : answer({ projects: [{ id: 'prj_1', name: 'one' }], pagination: { next: 123 } });
    }) as typeof fetch;
    expect(await vercelTeams('made-up', fetchImpl)).toEqual([{ id: 'team_a', slug: 'garden', name: 'Garden' }]);
    expect(await vercelProjects('made-up', 'team_a', fetchImpl)).toEqual({ projects: [{ id: 'prj_1', name: 'one' }, { id: 'prj_2', name: 'two' }], more: false });
    expect(asked.every((url) => url.startsWith('https://api.vercel.com/'))).toBe(true);
  });

  it('says why in words that carry neither the token nor the answer', async () => {
    const token = 'made-up-token-value';
    const refused = (async () => answer({ error: `bad token ${token}` }, 403)) as typeof fetch;
    const down = (async () => {
      throw new Error(`getaddrinfo ${token}`);
    }) as typeof fetch;
    await expect(vercelTeams(token, refused)).rejects.toThrow('Vercel refused the connected token: connect it again in Settings → Connectors');
    await expect(supabaseProjects(token, down)).rejects.toThrow('Supabase could not be reached');
  });
});
