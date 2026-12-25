import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('integrations / issues', () => {
  const prevHome = process.env.HOME;
  let home: string;

  afterEach(() => {
    process.env.HOME = prevHome;
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function load() {
    home = mkdtempSync(join(tmpdir(), 'sb-issues-'));
    process.env.HOME = home;
    // AbleTime lookups run in pairs and each imports this lazily. Vitest 4 can hand the
    // second of two concurrent first imports a half-loaded module, so load it up front.
    await import('./abletime-oauth.js');
    return {
      settings: await import('../store/app-settings.js'),
      issues: await import('./issues.js'),
    };
  }

  it('falls back to github when Linear preferred but not connected', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({ issueSource: 'linear' });
    expect(settings.resolveEffectiveIssueSource()).toBe('github');

    vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      if (args[0] === 'api') {
        return { stdout: 'octocat\n', stderr: '', exitCode: 0 };
      }
      return {
        stdout: JSON.stringify([
          {
            number: 12,
            title: 'Fix login',
            url: 'https://github.com/acme/app/issues/12',
            labels: [{ name: 'bug' }],
            assignees: [{ login: 'octocat' }],
          },
        ]),
        stderr: '',
        exitCode: 0,
      };
    });

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('github');
    expect(result.preferredSource).toBe('linear');
    expect(result.linearConnected).toBe(false);
    expect(result.abletimeConnected).toBe(false);
    expect(result.viewer?.login).toBe('octocat');
    expect(result.issues).toEqual([
      {
        id: 'gh-12',
        identifier: '#12',
        title: 'Fix login',
        url: 'https://github.com/acme/app/issues/12',
        labels: ['bug'],
        provider: 'github',
        assignee: 'octocat',
        assignees: ['octocat'],
      },
    ]);
  });

  it('falls back to github when AbleTime is preferred (not connected)', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({ issueSource: 'abletime' });
    expect(settings.getIssueSource()).toBe('abletime');
    expect(settings.resolveEffectiveIssueSource()).toBe('github');

    vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      if (args[0] === 'api') {
        return { stdout: 'octocat\n', stderr: '', exitCode: 0 };
      }
      return {
        stdout: JSON.stringify([
          {
            number: 3,
            title: 'AbleTime fallback',
            url: 'https://github.com/acme/app/issues/3',
            labels: [],
          },
        ]),
        stderr: '',
        exitCode: 0,
      };
    });

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('github');
    expect(result.preferredSource).toBe('abletime');
    expect(result.abletimeConnected).toBe(false);
    expect(result.issues[0]?.identifier).toBe('#3');
    expect(result.issues[0]?.provider).toBe('github');
  });

  it('uses AbleTime when connected and preferred', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({
      abletimeAccessToken: 'apt_test',
      issueSource: 'abletime',
    });
    expect(settings.resolveEffectiveIssueSource()).toBe('abletime');

    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { params?: { name?: string } };
      const name = body.params?.name;
      const payload =
        name === 'orientation'
          ? { viewer: { name: 'Grant' }, projects: [] }
          : { data: [{ id: 't1', reference: 'CRM-1', title: 'Track this', state: 'todo' }] };
      return {
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
          }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('abletime');
    expect(result.abletimeConnected).toBe(true);
    expect(result.issues[0]?.identifier).toBe('CRM-1');
    expect(result.issues[0]?.provider).toBe('abletime');
    expect(result.viewer?.name).toBe('Grant');
  });

  it('searches AbleTime without listing assigned tasks, and honors limit', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({
      abletimeAccessToken: 'apt_test',
      issueSource: 'abletime',
    });

    const names: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { params?: { name?: string } };
        const name = body.params?.name ?? '';
        names.push(name);
        const payload =
          name === 'orientation'
            ? { viewer: { name: 'Grant' }, projects: [] }
            : {
                data: [
                  { id: 't1', reference: 'CRM-1', title: 'Inbox one', state: 'todo' },
                  { id: 't2', reference: 'CRM-2', title: 'Inbox two', state: 'todo' },
                ],
              };
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
            }),
        };
      }),
    );

    const result = await issues.listIssues('/tmp/repo', { query: 'inbox', limit: 1 });
    expect(result.source).toBe('abletime');
    expect(names).toContain('search_tasks');
    expect(names).toContain('orientation');
    expect(names).not.toContain('list_tasks');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]?.identifier).toBe('CRM-1');
  });

  it('uses Linear when connected and preferred', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({
      linearApiKey: 'lin_api_test',
      issueSource: 'linear',
    });
    expect(settings.resolveEffectiveIssueSource()).toBe('linear');

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          viewer: {
            id: 'user-1',
            name: 'Matt',
            assignedIssues: {
              nodes: [
                {
                  id: 'abc',
                  identifier: 'ENG-1',
                  title: 'Ship it',
                  url: 'https://linear.app/eng-1',
                  labels: { nodes: [{ name: 'p0' }] },
                },
              ],
            },
          },
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('linear');
    expect(result.issues[0]?.identifier).toBe('ENG-1');
    expect(result.issues[0]?.provider).toBe('linear');
    expect(fetchMock).toHaveBeenCalled();
    const auth = (fetchMock.mock.calls[0]?.[1] as { headers?: Record<string, string> })
      ?.headers?.Authorization;
    expect(auth).toBe('lin_api_test');
  });

  it('searches Linear issues that are not assigned to the viewer', async () => {
    const { settings, issues } = await load();
    settings.updateIntegrationsSettings({
      linearApiKey: 'lin_api_test',
      issueSource: 'linear',
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          viewer: { id: 'user-1', name: 'Matt' },
          searchIssues: {
            nodes: [
              {
                id: 'open',
                identifier: 'ENG-2',
                title: 'Unowned inbox',
                url: 'https://linear.app/eng-2',
                labels: { nodes: [] },
              },
            ],
          },
        },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await issues.listIssues('/tmp/repo', {
      query: 'inbox',
      assignee: 'unassigned',
    });
    expect(result.issues[0]?.identifier).toBe('ENG-2');
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      query?: string;
      variables?: { term?: string; filter?: { assignee?: { null?: boolean } } };
    };
    expect(body.query).toContain('SideboardSearchIssues');
    expect(body.variables?.term).toBe('inbox');
    expect(body.variables?.filter?.assignee).toEqual({ null: true });
  });

  it('matches assignee filters including unassigned', async () => {
    const { issues } = await load();
    expect(issues.issueMatchesAssignee({ assignee: undefined }, 'unassigned')).toBe(true);
    expect(issues.issueMatchesAssignee({ assignee: 'Ada', assignees: ['Ada'] }, 'unassigned')).toBe(
      false,
    );
    expect(issues.issueMatchesAssignee({ assignee: 'Ada', assignees: ['Ada'] }, 'me', 'Ada')).toBe(
      true,
    );
    expect(issues.issueMatchesAssignee({ assignee: 'Ada', assignees: ['Ada'] }, 'all')).toBe(true);
  });

  it('passes GitHub unassigned search to gh', async () => {
    const { issues } = await load();
    const gh = vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      if (args[0] === 'api') {
        return { stdout: 'octocat\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'issue') {
        expect(args).toContain('--search');
        expect(args[args.indexOf('--search') + 1]).toContain('no:assignee');
        return { stdout: '[]', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const result = await issues.listIssues('/tmp/repo', { assignee: 'unassigned' });
    expect(result.source).toBe('github');
    expect(result.issues).toEqual([]);
    expect(gh).toHaveBeenCalled();
  });

  it('passes GitHub list limit to gh', async () => {
    const { issues } = await load();
    const gh = vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      if (args[0] === 'api') {
        return { stdout: 'octocat\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'issue') {
        expect(args).toContain('--limit');
        expect(args[args.indexOf('--limit') + 1]).toBe('41');
        return { stdout: '[]', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    await issues.listIssues('/tmp/repo', { limit: 41 });
    expect(gh).toHaveBeenCalled();
  });

  it('lists GitHub issues when the project field query fails for a non-scope error', async () => {
    const { issues } = await load();
    const calls: string[][] = [];
    vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      calls.push([...args]);
      const json = String(args[args.indexOf('--json') + 1] ?? '');
      if (json.includes('projectItems')) {
        return { stdout: '', stderr: 'HTTP 502: Bad Gateway', exitCode: 1 };
      }
      return {
        stdout: JSON.stringify([
          {
            number: 12,
            title: 'Fix login',
            url: 'https://github.com/acme/app/issues/12',
            labels: [],
            assignees: [],
          },
        ]),
        stderr: '',
        exitCode: 0,
      };
    });
    const listed = await issues.listGitHubIssues('/tmp/repo');
    expect(listed.map((issue) => issue.identifier)).toEqual(['#12']);
    expect(listed[0]?.projects).toBeUndefined();
    const lists = calls.filter((args) => args[0] === 'issue' && args[1] === 'list');
    expect(lists).toHaveLength(2);
    expect(lists[0]?.[lists[0].indexOf('--json') + 1]).toContain('projectItems');
    expect(lists[1]?.[lists[1].indexOf('--json') + 1]).not.toContain('projectItems');
  });

  it('passes GitHub updatedSince into search and loads comments for those issues', async () => {
    const { issues } = await load();
    const gh = vi.spyOn(await import('../git/run.js'), 'gh').mockImplementation(async (args) => {
      if (args[0] === 'api') {
        return { stdout: 'octocat\n', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'issue') {
        expect(args).toContain('--search');
        expect(args[args.indexOf('--search') + 1]).toContain('updated:>=2026-09-10T07:00:00Z');
        expect(args[args.indexOf('--json') + 1]).toContain('updatedAt');
        return {
          stdout: JSON.stringify([
            {
              number: 12,
              title: 'Fix login',
              url: 'https://github.com/acme/app/issues/12',
              labels: [],
              assignees: [{ login: 'octocat' }],
              createdAt: '2026-08-01T00:00:00.000Z',
              updatedAt: '2026-09-10T12:00:00.000Z',
            },
          ]),
          stderr: '',
          exitCode: 0,
        };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const comments = vi.spyOn(await import('./github-issues.js'), 'listGitHubIssueCommentsSince');
    comments.mockResolvedValue([
      {
        identifier: '#12',
        author: 'ada',
        createdAt: '2026-09-10T12:00:00.000Z',
        body: 'Please ship',
        url: 'https://github.com/acme/app/issues/12#issuecomment-1',
      },
    ]);
    const result = await issues.listIssues('/tmp/repo', {
      updatedSince: '2026-09-10T07:00:00.000Z',
    });
    expect(result.since).toBe('2026-09-10T07:00:00.000Z');
    expect(result.issues[0]?.updatedAt).toBe('2026-09-10T12:00:00.000Z');
    expect(result.comments).toEqual([
      {
        identifier: '#12',
        author: 'ada',
        createdAt: '2026-09-10T12:00:00.000Z',
        body: 'Please ship',
        url: 'https://github.com/acme/app/issues/12#issuecomment-1',
      },
    ]);
    expect(comments).toHaveBeenCalledWith(
      expect.objectContaining({
        since: '2026-09-10T07:00:00.000Z',
        issueIdentifiers: ['#12'],
      }),
    );
    expect(gh).toHaveBeenCalled();
  });

  it('does not call gh for GitHub issues when origin is Cursor', async () => {
    const { issues } = await load();
    const gh = vi.spyOn(await import('../git/run.js'), 'gh').mockRejectedValue(new Error('gh should not run'));
    vi.spyOn(await import('../git/worktree.js'), 'resolveOriginRemote').mockResolvedValue({
      forge: 'cursor',
      host: 'origin.cursor.com',
      slug: 'acme/notes',
    });

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('github');
    expect(result.issues).toEqual([]);
    expect(result.unavailableReason).toMatch(/no issue tracker/);
    expect(gh).not.toHaveBeenCalled();
  });

  it('does not call gh for GitHub issues when origin is Entire', async () => {
    const { issues } = await load();
    const gh = vi.spyOn(await import('../git/run.js'), 'gh').mockRejectedValue(new Error('gh should not run'));
    vi.spyOn(await import('../git/worktree.js'), 'resolveOriginRemote').mockResolvedValue({
      forge: 'entire',
      host: 'git.entire.io',
      slug: 'acme/notes',
    });

    const result = await issues.listIssues('/tmp/repo');
    expect(result.source).toBe('github');
    expect(result.issues).toEqual([]);
    expect(result.unavailableReason).toMatch(/Trails/);
    expect(gh).not.toHaveBeenCalled();
  });
});
