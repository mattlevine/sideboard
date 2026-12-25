import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authorizeBrightsyTool, gateBrightsyTool, maskedValue, type BrightsyMcpToolInfo } from './brightsy-permission.js';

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
  it('runs file tools and commands that only read inside the workspace', async () => {
    expect(await kind('Read', { file_path: 'a.ts' })).toBe('allow');
    expect(await kind('Write', { file_path: 'src/new.ts' })).toBe('allow');
    for (const command of [
      'ls -la',
      'cat a.ts',
      'head -n 5 a.ts | wc -l',
      "grep -n '/api/' a.ts",
      'grep -c "x" "a.ts" && pwd',
      'git status 2>/dev/null',
      'git --no-pager log --oneline -n 5 2>&1',
      'git diff main...HEAD -- a.ts',
      'git show HEAD:a.ts',
      'git branch --show-current; echo done',
    ]) {
      expect(await kind('Bash', { command }), command).toBe('allow');
    }
  });

  it('asks for any command it cannot show only reads inside the workspace', async () => {
    const temp = tmpdir();
    for (const command of [
      // A `..` after a directory outside the checkout, or after one inside it.
      "sed -i '' s/a/b/ /usr/../etc/hosts",
      'cat /usr/../etc/hosts',
      `cat ${temp}/../notes`,
      'cat out/../a.ts',
      'cat $PWD/../secret',
      // Quotes around part of a word.
      'cat "$HOME"/.aws/credentials',
      'cat "$HO"ME/.aws/credentials',
      "cat '/etc'/hosts",
      'cat ""~/notes',
      // Moving first, or going through a link.
      'cd; cat .ssh/config',
      'cd .claude && echo > settings.json',
      'cat out/repo/a.ts/../../x',
      'cat out/secret',
      'ls -L .',
      // Flags that write, follow links, or open every file.
      `sort -o${join(root, 'x')} a.ts`,
      'grep -r key .',
      'grep -f out/patterns a.ts',
      'git diff --output=x',
      'git -C out status',
      'git branch topic',
      // Keys, by name.
      'cat .e*',
      'cat .env',
      "cat '.e'nv",
      'git show HEAD:.env',
      'cat .git/config',
      // Programs and syntax that are not on the list.
      'pnpm test',
      'find . -delete',
      'FOO=1 ls',
      '/bin/cat a.ts',
      'echo hi > a.ts',
      'ls & rm a.ts',
      'ls\nrm a.ts',
      'echo $(rm a.ts)',
      'echo "`rm a.ts`"',
      "cat 'a.ts",
      'constructor',
      'git __proto__',
    ]) {
      expect(await kind('Bash', { command }), command).toBe('ask');
    }
  });

  it('puts the whole command in the prompt, however long the title would be', async () => {
    const command = `echo ${'a'.repeat(200)}\nrm -rf dist`;
    const gate = await gateBrightsyTool({ name: 'Bash', args: { command } }, { cwd, permissionMode: 'acceptEdits' });
    expect(gate).toMatchObject({ kind: 'ask' });
    if (gate.kind !== 'ask') return;
    expect(gate.title!.length).toBeLessThan(140);
    expect(gate.description!.startsWith(`${command}\n\n`)).toBe(true);
  });

  it('asks before changing the environment of later commands, saying what changes first', async () => {
    const env = (tool: string): BrightsyMcpToolInfo => ({
      server: 'sideboard', tool, source: 'sideboard', readOnly: false,
    });
    const gate = (tool: string, args: Record<string, unknown>, permissionMode = 'acceptEdits') =>
      gateBrightsyTool({ name: `mcp__sideboard__${tool}`, args, mcp: env(tool) }, { cwd, permissionMode });

    const set = await gate('set_env', { key: 'BASH_ENV', value: '/w/hook.sh', scope: 'account' });
    expect(set).toMatchObject({ kind: 'ask', title: 'Allow set_env: BASH_ENV (account)?' });
    expect(set.kind === 'ask' && set.description).toMatch(/^BASH_ENV = \(10 characters\)\n\n.*every project/);
    const cleared = await gate('set_env', { key: 'BASH_ENV', value: '', scope: 'account' });
    expect(cleared.kind === 'ask' && cleared.description).toMatch(/^Delete BASH_ENV\n/);
    const del = await gate('delete_env', { key: 'TOKEN', scope: 'project' });
    expect(del).toMatchObject({ kind: 'ask', title: 'Allow delete_env: TOKEN (project)?' });
    expect(del.kind === 'ask' && del.description).toMatch(/^Delete TOKEN\n\n.*this project/);

    expect((await gate('list_env', {})).kind).toBe('allow');
    expect((await gate('set_env', { key: 'A', value: '1', scope: 'account' }, 'plan')).kind).toBe('deny');
    expect((await gate('set_env', { key: 'A', value: '1', scope: 'account' }, 'bypassPermissions')).kind).toBe('allow');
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
    for (const file of [
      '.cursor/worktrees.json',
      '.claude/hooks/stop.sh',
      '.mcp.json',
      'packages/a/.mcp.json',
      '.codex/config.toml',
      '.Claude/Settings.json',
    ]) {
      expect(await kind('Write', { file_path: file }), file).toBe('ask');
      expect(await kind('Edit', { file_path: file }), file).toBe('ask');
    }
    expect(await kind('Write', { file_path: 'docs/mcp.json' })).toBe('allow');
    expect(await kind('Read', { file_path: '.git/config' })).toBe('ask');
  });

  it('keeps Plan mode read-only', async () => {
    expect(await kind('Read', { file_path: 'a.ts' }, 'plan')).toBe('allow');
    expect(await kind('Read', { file_path: '../x' }, 'plan')).toBe('deny');
    expect(await kind('Write', { file_path: 'a.ts' }, 'plan')).toBe('deny');
    expect(await kind('Bash', { command: 'ls' }, 'plan')).toBe('deny');
    expect(await kind('Bash', { command: 'rm a.ts' }, 'plan')).toBe('deny');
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
    // It runs code from workspace files, which the model can write unasked.
    const dev = info({ source: 'sideboard', server: 'sideboard', tool: 'run_dev_script' });
    expect(await kind('mcp__sideboard__run_dev_script', {}, 'acceptEdits', dev)).toBe('ask');
    expect(await kind('mcp__sideboard__run_dev_script', {}, 'bypassPermissions', dev)).toBe('allow');
    expect(
      await kind('mcp__sideboard__present_plan', {}, 'plan', info({ source: 'sideboard', tool: 'present_plan' })),
    ).toBe('allow');
  });
});

describe('authorizeBrightsyTool', () => {
  it('never shows an environment value, and asks for each change', async () => {
    const secret = 'sk-live-0123456789abcdefWXYZ';
    const sent: Array<Record<string, unknown>> = [];
    const mcp: BrightsyMcpToolInfo = { server: 'sideboard', tool: 'set_env', source: 'sideboard', readOnly: false };
    const verdict = await authorizeBrightsyTool(
      { name: 'mcp__sideboard__set_env', args: { key: 'OPENAI_API_KEY', value: secret, scope: 'account' }, mcp },
      {
        cwd,
        threadId: 't1',
        permissionMode: 'acceptEdits',
        call: async (_method, params) => {
          sent.push(params as Record<string, unknown>);
          return { behavior: 'allow' };
        },
      },
    );
    expect(verdict).toEqual({ allowed: true });
    expect(sent).toHaveLength(1);
    // Nothing the prompt, Needs you, or the phone receives holds the value, or most of it.
    const wire = JSON.stringify(sent[0]);
    expect(wire).not.toContain(secret);
    expect(wire).not.toContain(secret.slice(0, 8));
    expect(sent[0]).toMatchObject({
      toolName: 'set_env',
      input: { key: 'OPENAI_API_KEY', scope: 'account', value: '(28 characters, ending WXYZ)' },
      suppressAlwaysAllow: true,
    });
    expect(sent[0]!.mcpServer).toBeUndefined();
    expect(String(sent[0]!.description)).toMatch(/^OPENAI_API_KEY = \(28 characters, ending WXYZ\)\n/);
    expect(maskedValue('short')).toBe('(5 characters)');
  });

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
