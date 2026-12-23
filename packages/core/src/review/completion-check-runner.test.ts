import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../git/run.js', () => ({ gh: vi.fn(), git: vi.fn() }));
vi.mock('../git/worktree.js', () => ({
  getPrMeta: vi.fn(),
  resolveDiffBaseRef: vi.fn(async (_cwd: string, ref: string) => `origin/${ref}`),
}));

import { gh, git } from '../git/run.js';
import { checkerEnv, oneShotArgs, prDiff, type LivePr } from './completion-check-runner.js';

const lookupOf = (pr: LivePr | null) => ({ lookup: async () => pr });

const ghMock = vi.mocked(gh);
const gitMock = vi.mocked(git);
const PR = 'https://github.com/o/r/pull/7';
const worker = { worktreePath: '/wt', repoPath: '/repo' };
const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
const failed = { stdout: '', stderr: 'nope', exitCode: 1 };

describe('one-shot isolation', () => {
  it('Claude: Read only, no MCP config, no claude.ai connectors', () => {
    const args = oneShotArgs('claude', { images: [], readDirs: ['/wt/.context/evidence'], out: '/t/v' });
    expect(args).toEqual(expect.arrayContaining(['-p', '--strict-mcp-config', '--allowedTools', 'Read']));
    expect(args).not.toContain('--mcp-config');
    expect(args.join(' ')).toContain('--add-dir /wt/.context/evidence');
    const env = checkerEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1' });
    expect(env).toMatchObject({ PATH: '/bin', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("Codex: read-only, no Apps or plugins, and every user MCP server off", () => {
    const args = oneShotArgs('codex', { images: ['/wt/a.png'], readDirs: [], out: '/t/v', codexMcpNames: ['linear', 'gmail'] });
    const flat = args.join(' ');
    expect(flat).toContain('--sandbox read-only');
    expect(flat).toContain('features.apps=false');
    expect(flat).toContain('features.plugins=false');
    expect(flat).toContain('mcp_servers.linear.enabled=false');
    expect(flat).toContain('mcp_servers.gmail.enabled=false');
    expect(flat).toContain('-i /wt/a.png');
    expect(args.slice(-2)).toEqual(['-o', '/t/v']);
  });
});

describe('prDiff', () => {
  beforeEach(() => {
    ghMock.mockReset();
    gitMock.mockReset();
  });

  it("uses GitHub's diff of the PR when it can", async () => {
    ghMock.mockResolvedValueOnce(ok('diff --git a/x b/x'));
    expect(await prDiff(worker, PR, lookupOf(null))).toBe('diff --git a/x b/x');
    expect(gitMock).not.toHaveBeenCalled();
  });

  it("falls back to the PR's own base and head, not the default branch against HEAD", async () => {
    ghMock.mockResolvedValueOnce(failed);
    gitMock.mockResolvedValueOnce(ok('')).mockResolvedValueOnce(ok('local diff'));
    const pr: LivePr = { url: PR, state: 'OPEN', baseRefName: 'stack/base', headSha: 'abc123' };
    expect(await prDiff(worker, PR, lookupOf(pr))).toBe('local diff');
    expect(gitMock.mock.calls[1]![0]).toEqual(['diff', 'origin/stack/base...abc123']);
  });

  it('errors when the base and head cannot be established', async () => {
    ghMock.mockResolvedValue(failed);
    await expect(prDiff(worker, PR, lookupOf(null))).rejects.toThrow(/base and head/);
    gitMock.mockResolvedValueOnce(failed);
    const pr: LivePr = { url: PR, state: 'OPEN', baseRefName: 'main', headSha: 'missing' };
    await expect(prDiff(worker, PR, lookupOf(pr))).rejects.toThrow(/head commit is not in this checkout/);
  });
});

describe('prDiff after a correction', () => {
  beforeEach(() => {
    ghMock.mockReset();
    gitMock.mockReset();
  });

  it("waits until GitHub's PR head is the pushed fix before reading the diff", async () => {
    const order: string[] = [];
    gitMock.mockResolvedValueOnce(ok('fixsha\n'));
    const heads = ['oldsha', 'oldsha', 'fixsha'];
    const lookup = async () => {
      order.push('lookup');
      return { url: PR, state: 'OPEN', baseRefName: 'main', headSha: heads.shift()! };
    };
    ghMock.mockImplementation(async () => (order.push('diff'), ok('diff of the fix')));
    expect(await prDiff(worker, PR, { afterCorrection: true, lookup, delayMs: 0 })).toBe('diff of the fix');
    expect(order).toEqual(['lookup', 'lookup', 'lookup', 'diff']);
  });

  it('gives up after a few tries and judges what the PR has', async () => {
    gitMock.mockResolvedValueOnce(ok('unpushed'));
    const lookup = vi.fn(async () => ({ url: PR, state: 'OPEN', baseRefName: 'main', headSha: 'prsha' }));
    ghMock.mockResolvedValueOnce(ok('pr diff'));
    expect(await prDiff(worker, PR, { afterCorrection: true, lookup, delayMs: 0 })).toBe('pr diff');
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('a first check does not wait', async () => {
    const lookup = vi.fn(async () => null);
    ghMock.mockResolvedValueOnce(ok('pr diff'));
    expect(await prDiff(worker, PR, { lookup })).toBe('pr diff');
    expect(lookup).not.toHaveBeenCalled();
    expect(gitMock).not.toHaveBeenCalled();
  });
});
