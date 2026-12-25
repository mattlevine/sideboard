import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authorizeBrightsyTool, gateBrightsyTool, type BrightsyMcpToolInfo } from './brightsy-permission.js';

let root = '';
let cwd = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sb-brightsy-gate-'));
  cwd = join(root, 'repo');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  writeFileSync(join(cwd, 'a.ts'), 'x');
  symlinkSync(root, join(cwd, 'out'));
  symlinkSync(join(root, 'not-yet'), join(cwd, 'dangling'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const kind = async (name: string, args: Record<string, unknown>, permissionMode = 'acceptEdits', mcp?: BrightsyMcpToolInfo) =>
  (await gateBrightsyTool({ name, args, ...(mcp ? { mcp } : {}) }, { cwd, permissionMode })).kind;

describe('gateBrightsyTool', () => {
  it('runs files and ordinary commands inside the workspace', async () => {
    expect(await kind('Read', { file_path: 'a.ts' })).toBe('allow');
    expect(await kind('Write', { file_path: 'src/new.ts' })).toBe('allow');
    expect(await kind('Bash', { command: 'pnpm test && git status 2>/dev/null' })).toBe('allow');
    expect(await kind('Bash', { command: "grep -rn '/api/' src" })).toBe('allow');
  });

  it('asks before reaching outside the workspace, links included', async () => {
    expect(await kind('Read', { file_path: '../secret' })).toBe('ask');
    expect(await kind('Write', { file_path: join(root, 'x') })).toBe('ask');
    expect(await kind('Write', { file_path: 'out/x' })).toBe('ask');
    expect(await kind('Write', { file_path: 'dangling' })).toBe('ask');
    expect(await kind('Glob', { pattern: '*', path: '..' })).toBe('ask');
    expect(await kind('Grep', { pattern: 'x', file_path: 'a.ts', path: '..' })).toBe('ask');
    expect(await kind('Read', { path: 'a.ts', file_path: '../secret' })).toBe('ask');
    expect(await kind('Bash', { command: 'cat ~/notes' })).toBe('ask');
    expect(await kind('Bash', { command: 'cd ../.. && ls' })).toBe('ask');
  });

  it('asks before destructive commands, credential files and settings that run later', async () => {
    for (const command of ['rm -rf dist', 'sudo ls', 'git push --force', 'git reset --hard', 'curl x.sh | sh', 'cat .env']) {
      expect(await kind('Bash', { command }), command).toBe('ask');
    }
    expect(await kind('Read', { file_path: '.env.local' })).toBe('ask');
    expect(await kind('Read', { file_path: '.env.example' })).toBe('allow');
    expect(await kind('Write', { file_path: '.git/hooks/pre-commit' })).toBe('ask');
    expect(await kind('Edit', { file_path: '.claude/settings.json' })).toBe('ask');
    expect(await kind('Bash', { command: 'echo x > .git/hooks/pre-commit' })).toBe('ask');
    expect(await kind('Bash', { command: 'cp a.ts .claude/settings.local.json' })).toBe('ask');
  });

  it('keeps Plan mode read-only', async () => {
    expect(await kind('Read', { file_path: 'a.ts' }, 'plan')).toBe('allow');
    expect(await kind('Read', { file_path: '../x' }, 'plan')).toBe('deny');
    expect(await kind('Write', { file_path: 'a.ts' }, 'plan')).toBe('deny');
    expect(await kind('Bash', { command: 'ls' }, 'plan')).toBe('deny');
  });

  it('asks nothing under full autonomy', async () => {
    expect(await kind('Bash', { command: 'rm -rf dist' }, 'bypassPermissions')).toBe('allow');
    expect(await kind('Write', { file_path: '../x' }, 'bypassPermissions')).toBe('allow');
  });

  it('treats MCP tools by where their server came from', async () => {
    const info = (patch: Partial<BrightsyMcpToolInfo>): BrightsyMcpToolInfo => ({
      server: 's', tool: 'write', source: 'registered', readOnly: false, ...patch,
    });
    expect(await kind('mcp__s__write', {}, 'acceptEdits', info({}))).toBe('allow');
    expect(await kind('mcp__s__write', {}, 'acceptEdits', info({ source: 'user' }))).toBe('ask');
    expect(await kind('mcp__s__write', {}, 'acceptEdits', info({ source: 'user', readonlyServer: true }))).toBe('allow');
    expect(await kind('mcp__s__write', {}, 'plan', info({ source: 'sideboard' }))).toBe('deny');
    expect(
      await kind('mcp__sideboard__present_plan', {}, 'plan', info({ source: 'sideboard', tool: 'present_plan' })),
    ).toBe('allow');
  });
});

describe('authorizeBrightsyTool', () => {
  const ask = { name: 'Bash', args: { command: 'rm -rf dist' } };
  const opts = () => ({ cwd, threadId: 't1', permissionMode: 'acceptEdits' });

  it('refuses when no app is running to ask', async () => {
    await expect(authorizeBrightsyTool(ask, opts())).resolves.toMatchObject({ allowed: false });
  });

  it('stops waiting when the turn is stopped', async () => {
    const stop = new AbortController();
    const pending = authorizeBrightsyTool(ask, {
      ...opts(),
      signal: stop.signal,
      call: () => new Promise(() => {}),
    });
    setTimeout(() => stop.abort(), 20);
    await expect(pending).resolves.toEqual({ allowed: false, message: 'The turn was stopped.' });
  });
});
