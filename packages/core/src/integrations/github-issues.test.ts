import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  commentGitHubIssue,
  createGitHubIssue,
  downloadGitHubIssueAttachment,
  getGitHubIssue,
  githubRelationEditFlag,
  listGitHubIssueCommentsSince,
  listGitHubProjects,
  parseGitHubIssueNumber,
  updateGitHubIssue,
} from './github-issues.js';
import { updateIntegrationsSettings } from '../store/app-settings.js';

vi.mock('../git/worktree.js', () => ({
  resolveRepoRoot: async (cwd: string) => cwd || '/tmp/repo',
  resolveGithubRepoSlug: async () => 'acme/app',
  ghRepoSelectArgs: (slug: string) => ['-R', slug],
}));

const gh = vi.fn();
vi.mock('../git/run.js', () => ({
  gh: (...args: unknown[]) => gh(...args),
  resolveGhAuthToken: async () => 'ghs_test',
}));

afterEach(() => {
  gh.mockReset();
  vi.unstubAllGlobals();
});

describe('parseGitHubIssueNumber', () => {
  it('accepts #123, gh-123, and URLs', () => {
    expect(parseGitHubIssueNumber('#12')).toBe(12);
    expect(parseGitHubIssueNumber('gh-12')).toBe(12);
    expect(parseGitHubIssueNumber('https://github.com/acme/app/issues/12')).toBe(12);
  });
});

describe('github projects', () => {
  it('reads project titles on get', async () => {
    gh.mockImplementation(async (args: string[]) => {
      if (args[1] === 'view' && args.at(-1) === 'projectItems') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ projectItems: [{ title: 'Roadmap', id: 'PVT_1' }] }),
          stderr: '',
        };
      }
      if (args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 12,
            title: 'Fix',
            url: 'https://github.com/acme/app/issues/12',
            state: 'OPEN',
            labels: [],
            assignees: [],
            comments: [],
          }),
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    });
    const issue = await getGitHubIssue('#12', { repoPath: '/tmp/repo' });
    expect(issue.projects).toEqual([{ id: 'PVT_1', name: 'Roadmap' }]);
    expect(issue.projectsError).toBeUndefined();
  });

  it('reports a missing read:project scope without failing the issue', async () => {
    gh.mockImplementation(async (args: string[]) => {
      if (args[1] === 'view' && args.at(-1) === 'projectItems') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'error: your authentication token is missing required scopes [read:project]',
        };
      }
      if (args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 12,
            title: 'Fix',
            url: 'https://github.com/acme/app/issues/12',
            labels: [],
            assignees: [],
            comments: [],
          }),
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    });
    const issue = await getGitHubIssue('#12', { repoPath: '/tmp/repo' });
    expect(issue.projects).toEqual([]);
    expect(issue.projectsError).toMatch(/gh auth refresh -s read:project/);
  });

  it('lists the user and repo-owner projects', async () => {
    gh.mockImplementation(async (args: string[]) => {
      if (args[0] !== 'project') {
        return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
      }
      const owner = args.includes('--owner') ? args[args.indexOf('--owner') + 1] : '';
      const row = owner
        ? {
            id: 'PVT_org',
            number: 2,
            title: 'Org board',
            url: 'https://github.com/orgs/acme/projects/2',
            owner: { login: 'acme' },
          }
        : { id: 'PVT_me', number: 1, title: 'Mine', owner: { login: 'octocat' } };
      return { exitCode: 0, stdout: JSON.stringify([row]), stderr: '' };
    });
    const projects = await listGitHubProjects({ repoPath: '/tmp/repo' });
    expect(projects.map((project) => project.title).sort()).toEqual(['Mine', 'Org board']);
    expect(projects.find((project) => project.title === 'Org board')?.owner).toBe('acme');
  });
});

describe('githubRelationEditFlag', () => {
  it('maps blockedBy / blocks to gh issue edit flags', () => {
    expect(githubRelationEditFlag('blocked-by')).toBe('--add-blocked-by');
    expect(githubRelationEditFlag('blocks', true)).toBe('--remove-blocking');
  });
});

describe('github issue writes', () => {
  it('views an issue with comments', async () => {
    gh.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        number: 12,
        title: 'Fix login',
        url: 'https://github.com/acme/app/issues/12',
        state: 'OPEN',
        body: 'Steps',
        labels: [{ name: 'bug' }],
        assignees: [{ login: 'octocat' }],
        comments: [{ id: '1', body: 'Looks good', author: { login: 'ada' } }],
      }),
      stderr: '',
    });
    const issue = await getGitHubIssue('#12', { repoPath: '/tmp/repo' });
    expect(issue.identifier).toBe('#12');
    expect(issue.comments[0]?.body).toBe('Looks good');
    expect(issue.attachments).toEqual([]);
    expect(issue.projects).toEqual([]);
    expect(gh.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['issue', 'view', '12', '-R', 'acme/app']),
    );
  });

  it('comments, closes, and creates a spin-off', async () => {
    gh.mockImplementation(async (args: string[]) => {
      if (args[1] === 'comment') {
        return { exitCode: 0, stdout: 'https://github.com/acme/app/issues/12#issuecomment-1', stderr: '' };
      }
      if (args[1] === 'close') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (args[1] === 'create') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 13,
            title: 'Follow-up',
            url: 'https://github.com/acme/app/issues/13',
          }),
          stderr: '',
        };
      }
      if (args[1] === 'view') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: args[2] === '13' ? 13 : 12,
            title: args[2] === '13' ? 'Follow-up' : 'Fix login',
            url: `https://github.com/acme/app/issues/${args[2]}`,
            state: args[2] === '12' ? 'CLOSED' : 'OPEN',
            labels: [],
            assignees: [],
            comments: [],
          }),
          stderr: '',
        };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    });

    const comment = await commentGitHubIssue(
      { id: '12', body: 'Done' },
      { repoPath: '/tmp/repo' },
    );
    expect(comment.url).toContain('issuecomment');

    const closed = await updateGitHubIssue(
      { id: '#12', state: 'closed' },
      { repoPath: '/tmp/repo' },
    );
    expect(closed.state).toBe('CLOSED');

    const spin = await createGitHubIssue(
      { title: 'Follow-up', parent: '#12' },
      { repoPath: '/tmp/repo' },
    );
    expect(spin.identifier).toBe('#13');
    const createArgs = gh.mock.calls.find((call) => call[0]?.[1] === 'create')?.[0] as string[];
    expect(createArgs.join(' ')).toMatch(/Spin-off of #12/);
  });

  it('updates labels, project, parent, and blocked-by', async () => {
    gh.mockImplementation(async (args: string[]) => {
      if (args[1] === 'view') {
        const json = args.includes('projectItems')
          ? { projectItems: [{ title: 'Old board' }] }
          : {
              number: 12,
              title: 'Fix login',
              url: 'https://github.com/acme/app/issues/12',
              state: 'OPEN',
              labels: [{ name: 'old' }],
              assignees: [],
              comments: [],
            };
        return { exitCode: 0, stdout: JSON.stringify(json), stderr: '' };
      }
      if (args[1] === 'edit') {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
    });
    await updateGitHubIssue(
      {
        id: '#12',
        labels: ['bug'],
        project: 'Roadmap',
        parent: '#10',
        relations: [{ type: 'blockedBy', issue: '#8' }],
      },
      { repoPath: '/tmp/repo' },
    );
    const view = gh.mock.calls.find((call) =>
      (call[0] as string[] | undefined)?.includes('projectItems'),
    )?.[0] as string[];
    expect(view).toEqual(expect.arrayContaining(['--json', 'projectItems']));
    expect(view.at(-1)).toBe('projectItems');
    const edit = gh.mock.calls.find((call) => call[0]?.[1] === 'edit')?.[0] as string[];
    expect(edit).toEqual(
      expect.arrayContaining([
        'issue',
        'edit',
        '12',
        '--add-label',
        'bug',
        '--remove-label',
        'old',
        '--add-project',
        'Roadmap',
        '--remove-project',
        'Old board',
        '--parent',
        '10',
        '--add-blocked-by',
        '8',
      ]),
    );
  });
});

describe('listGitHubIssueCommentsSince', () => {
  it('keeps comments on the requested issue numbers', async () => {
    gh.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify([
        {
          body: 'On mine',
          created_at: '2026-09-10T12:00:00.000Z',
          issue_url: 'https://api.github.com/repos/acme/app/issues/12',
          user: { login: 'ada' },
        },
        {
          body: 'On theirs',
          created_at: '2026-09-10T12:00:00.000Z',
          issue_url: 'https://api.github.com/repos/acme/app/issues/99',
          user: { login: 'ada' },
        },
      ]),
      stderr: '',
    });
    const comments = await listGitHubIssueCommentsSince({
      since: '2026-09-10T00:00:00.000Z',
      repoPath: '/tmp/repo',
      issueIdentifiers: ['#12'],
    });
    expect(comments).toEqual([
      {
        identifier: '#12',
        author: 'ada',
        createdAt: '2026-09-10T12:00:00.000Z',
        body: 'On mine',
      },
    ]);
    const path = String(gh.mock.calls[0]?.[0]?.[1] ?? '');
    expect(path).toContain('repos/acme/app/issues/comments?since=');
    expect(path).toContain('direction=desc');
    expect(path).toContain('per_page=100');
    expect(path).toContain('page=1');
  });

  it('returns no comments when the inbox issue allowlist is empty', async () => {
    const comments = await listGitHubIssueCommentsSince({
      since: '2026-09-10T00:00:00.000Z',
      repoPath: '/tmp/repo',
      issueIdentifiers: [],
    });
    expect(comments).toEqual([]);
    expect(gh).not.toHaveBeenCalled();
  });

  it('pages newest-first until it finds comments on the inbox issues', async () => {
    gh.mockImplementation(async (args: string[]) => {
      const path = String(args[1] ?? '');
      const page = path.includes('page=2') ? 2 : 1;
      const noise = {
        body: 'Noise',
        created_at: '2026-09-11T12:00:00.000Z',
        issue_url: 'https://api.github.com/repos/acme/app/issues/99',
        user: { login: 'ada' },
      };
      return {
        exitCode: 0,
        stdout: JSON.stringify(
          page === 1
            ? Array.from({ length: 100 }, () => noise)
            : [
                {
                  body: 'On mine',
                  created_at: '2026-09-10T12:00:00.000Z',
                  issue_url: 'https://api.github.com/repos/acme/app/issues/12',
                  user: { login: 'ada' },
                },
              ],
        ),
        stderr: '',
      };
    });
    const comments = await listGitHubIssueCommentsSince({
      since: '2026-09-10T00:00:00.000Z',
      repoPath: '/tmp/repo',
      issueIdentifiers: ['#12'],
      limit: 1,
    });
    expect(comments).toEqual([
      {
        identifier: '#12',
        author: 'ada',
        createdAt: '2026-09-10T12:00:00.000Z',
        body: 'On mine',
      },
    ]);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(String(gh.mock.calls[0]?.[0]?.[1] ?? '')).toContain('per_page=100');
    expect(String(gh.mock.calls[1]?.[0]?.[1] ?? '')).toContain('page=2');
  });

  it('lists user-attachment URLs from the body and comments', async () => {
    gh.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        number: 12,
        title: 'Fix login',
        url: 'https://github.com/acme/app/issues/12',
        body: 'See ![shot](https://github.com/user-attachments/assets/abc-123)',
        labels: [],
        assignees: [],
        comments: [
          {
            body: 'Also https://private-user-images.githubusercontent.com/1/x.png',
            author: { login: 'ada' },
          },
        ],
      }),
      stderr: '',
    });
    const issue = await getGitHubIssue('#12', { repoPath: '/tmp/repo' });
    expect(issue.attachments.map((item) => item.url)).toEqual([
      'https://github.com/user-attachments/assets/abc-123',
      'https://private-user-images.githubusercontent.com/1/x.png',
    ]);
  });

  it('downloads a GitHub user-attachment with gh auth', async () => {
    const worktree = mkdtempSync(join(tmpdir(), 'sb-gh-att-'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer ghs_test');
        return {
          ok: true,
          headers: {
            get(name: string) {
              if (name === 'content-type') return 'image/png';
              if (name === 'content-disposition') return 'attachment; filename="shot.png"';
              return null;
            },
          },
          arrayBuffer: async () => new Uint8Array([9, 8, 7]).buffer,
        };
      }),
    );
    const saved = await downloadGitHubIssueAttachment(
      { url: 'https://github.com/user-attachments/assets/abc-123' },
      { repoPath: worktree },
    );
    expect(saved.path).toBe('.context/attachments/shot.png');
    expect(readFileSync(join(worktree, saved.path))).toEqual(Buffer.from([9, 8, 7]));
  });

  it('downloads with the Settings → Git PAT, not the gh login, in token mode', async () => {
    updateIntegrationsSettings({ githubGitAuthMode: 'token', githubPat: 'ghp_settings_pat' });
    const sent: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push((init?.headers as Record<string, string>).Authorization!);
        return {
          ok: true,
          headers: { get: (name: string) => (name === 'content-type' ? 'image/png' : null) },
          arrayBuffer: async () => new Uint8Array([1]).buffer,
        };
      }),
    );
    try {
      await downloadGitHubIssueAttachment(
        { url: 'https://github.com/user-attachments/assets/abc-123' },
        { repoPath: mkdtempSync(join(tmpdir(), 'sb-gh-att-')) },
      );
    } finally {
      updateIntegrationsSettings({ githubGitAuthMode: 'auto', githubPat: null });
    }
    expect(sent).toEqual(['Bearer ghp_settings_pat']);
  });
});
