import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('listLinearProjects', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('pages project names and includes project on assigned-issue lists', async () => {
    process.env.SIDEBOARD_APP_DATA = mkdtempSync(join(tmpdir(), 'sb-linear-projects-'));
    const settings = await import('../store/app-settings.js');
    settings.updateIntegrationsSettings({ linearApiKey: 'lin_api_test' });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        variables?: { after?: string };
      };
      const query = payload.query ?? '';
      if (query.includes('SideboardAssignedIssues')) {
        expect(query).toContain('project { id name }');
        return {
          ok: true,
          json: async () => ({
            data: {
              viewer: {
                id: 'user-1',
                name: 'Matt',
                assignedIssues: {
                  nodes: [
                    {
                      id: 'issue-uuid',
                      identifier: 'ENG-9',
                      title: 'Ship it',
                      url: 'https://linear.app/acme/issue/ENG-9',
                      project: { id: 'proj-1', name: 'Ship' },
                    },
                  ],
                },
              },
            },
          }),
        };
      }
      const node = payload.variables?.after
        ? { id: 'proj-2', name: 'Infra', slugId: 'infra' }
        : { id: 'proj-1', name: 'Ship', slugId: 'ship' };
      return {
        ok: true,
        json: async () => ({
          data: {
            projects: {
              nodes: [node],
              pageInfo: payload.variables?.after
                ? { hasNextPage: false }
                : { hasNextPage: true, endCursor: 'c1' },
            },
          },
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);
    const linear = await import('./linear.js');
    await expect(linear.listLinearProjects()).resolves.toEqual([
      { id: 'proj-1', name: 'Ship', slugId: 'ship' },
      { id: 'proj-2', name: 'Infra', slugId: 'infra' },
    ]);
    const listed = await linear.listLinearAssignedIssues();
    expect(listed.issues[0]?.projects).toEqual([{ id: 'proj-1', name: 'Ship' }]);
  });
});

describe('createLinear project planning tools', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;

  afterEach(() => {
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('creates initiative, project (with initiative link), and milestone', async () => {
    process.env.SIDEBOARD_APP_DATA = mkdtempSync(join(tmpdir(), 'sb-linear-create-'));
    const settings = await import('../store/app-settings.js');
    settings.updateIntegrationsSettings({ linearApiKey: 'lin_api_test' });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        variables?: { input?: Record<string, unknown> };
      };
      const query = payload.query ?? '';
      if (query.includes('SideboardTeams') || query.includes('teams(')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              viewer: { id: 'user-1', name: 'Matt' },
              teams: {
                nodes: [
                  {
                    id: 'team-1',
                    key: 'ENG',
                    name: 'Engineering',
                    states: { nodes: [] },
                  },
                ],
              },
            },
          }),
        };
      }
      if (query.includes('SideboardInitiativeCreate')) {
        expect(payload.variables?.input).toMatchObject({
          name: 'Q1 Goals',
          status: 'Active',
          ownerId: 'user-1',
        });
        return {
          ok: true,
          json: async () => ({
            data: {
              initiativeCreate: {
                success: true,
                initiative: {
                  id: 'ini-1',
                  name: 'Q1 Goals',
                  url: 'https://linear.app/acme/initiative/ini-1',
                  status: 'Active',
                  owner: { id: 'user-1', name: 'Matt' },
                },
              },
            },
          }),
        };
      }
      if (query.includes('SideboardProjectCreate')) {
        expect(payload.variables?.input).toMatchObject({
          name: 'Ship',
          teamIds: ['team-1'],
        });
        return {
          ok: true,
          json: async () => ({
            data: {
              projectCreate: {
                success: true,
                project: {
                  id: 'proj-1',
                  name: 'Ship',
                  slugId: 'ship',
                  url: 'https://linear.app/acme/project/ship',
                },
              },
            },
          }),
        };
      }
      if (query.includes('SideboardInitiativeToProjectCreate')) {
        expect(payload.variables?.input).toEqual({
          initiativeId: 'ini-1',
          projectId: 'proj-1',
        });
        return {
          ok: true,
          json: async () => ({
            data: { initiativeToProjectCreate: { success: true } },
          }),
        };
      }
      if (query.includes('SideboardProjectMilestoneCreate')) {
        expect(payload.variables?.input).toMatchObject({
          projectId: 'proj-1',
          name: 'Beta',
          targetDate: '2026-06-01',
        });
        return {
          ok: true,
          json: async () => ({
            data: {
              projectMilestoneCreate: {
                success: true,
                projectMilestone: {
                  id: 'ms-1',
                  name: 'Beta',
                  targetDate: '2026-06-01',
                  project: { id: 'proj-1', name: 'Ship' },
                },
              },
            },
          }),
        };
      }
      if (query.includes('SideboardInitiatives')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              initiatives: {
                nodes: [{ id: 'ini-1', name: 'Q1 Goals', status: 'Active' }],
                pageInfo: { hasNextPage: false },
              },
            },
          }),
        };
      }
      if (query.includes('SideboardProjects')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              projects: {
                nodes: [{ id: 'proj-1', name: 'Ship', slugId: 'ship' }],
                pageInfo: { hasNextPage: false },
              },
            },
          }),
        };
      }
      throw new Error(`unexpected query: ${query.slice(0, 80)}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const planning = await import('./linear-projects.js');
    await expect(
      planning.createLinearInitiative({ name: 'Q1 Goals', status: 'active', owner: 'me' }),
    ).resolves.toMatchObject({ id: 'ini-1', name: 'Q1 Goals', status: 'Active' });
    await expect(
      planning.createLinearProject({ name: 'Ship', team: 'ENG', initiative: 'Q1 Goals' }),
    ).resolves.toMatchObject({ id: 'proj-1', name: 'Ship', initiativeId: 'ini-1' });
    await expect(
      planning.createLinearProjectMilestone({
        project: 'Ship',
        name: 'Beta',
        targetDate: '2026-06-01',
      }),
    ).resolves.toMatchObject({
      id: 'ms-1',
      name: 'Beta',
      project: { id: 'proj-1', name: 'Ship' },
    });
  });
});
