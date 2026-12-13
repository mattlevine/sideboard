import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { threadChildEnv } from '../store/env-scope.js';
import {
  applyAgentRunnerHeapEnv,
  applyPromptCacheTtlEnv,
  AGENT_RUNNER_MAX_OLD_SPACE_MB,
  launchAgentProcess,
  withMaxOldSpaceSize,
} from './spawn.js';
import type { AgentKind } from '../types/thread.js';

describe('applyPromptCacheTtlEnv', () => {
  it('opts Claude and OpenCode into 1h cache TTL', () => {
    const claude: NodeJS.ProcessEnv = {};
    applyPromptCacheTtlEnv('claude', claude);
    expect(claude.ENABLE_PROMPT_CACHING_1H).toBe('1');
    expect(claude.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h');
    expect(claude.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('1h');

    const opencode: NodeJS.ProcessEnv = {};
    applyPromptCacheTtlEnv('opencode', opencode);
    expect(opencode.OPENCODE_ANTHROPIC_PROMPT_CACHING_1H).toBe('1');
  });

  it('does not override an explicit 5m force', () => {
    const claude: NodeJS.ProcessEnv = { FORCE_PROMPT_CACHING_5M: '1' };
    applyPromptCacheTtlEnv('claude', claude);
    expect(claude.ENABLE_PROMPT_CACHING_1H).toBeUndefined();
    expect(claude.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
    expect(claude.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBeUndefined();

    const opencode: NodeJS.ProcessEnv = {
      OPENCODE_ANTHROPIC_FORCE_PROMPT_CACHING_5M: '1',
    };
    applyPromptCacheTtlEnv('opencode', opencode);
    expect(opencode.OPENCODE_ANTHROPIC_PROMPT_CACHING_1H).toBeUndefined();
  });

  it('does not override an explicit Claude TTL already in env', () => {
    const claude: NodeJS.ProcessEnv = {
      ENABLE_PROMPT_CACHING_1H: '0',
      CLAUDE_CODE_PROMPT_CACHE_TTL: '5m',
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m',
    };
    applyPromptCacheTtlEnv('claude', claude);
    expect(claude.ENABLE_PROMPT_CACHING_1H).toBe('0');
    expect(claude.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m');
    expect(claude.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('5m');
  });

  it('leaves Codex / Cursor / Brightsy env unchanged', () => {
    const env: NodeJS.ProcessEnv = {};
    applyPromptCacheTtlEnv('codex', env);
    applyPromptCacheTtlEnv('cursor', env);
    applyPromptCacheTtlEnv('brightsy', env);
    expect(env.ENABLE_PROMPT_CACHING_1H).toBeUndefined();
    expect(env.CLAUDE_CODE_PROMPT_CACHE_TTL).toBeUndefined();
    expect(env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBeUndefined();
    expect(env.OPENCODE_ANTHROPIC_PROMPT_CACHING_1H).toBeUndefined();
  });
});

describe('withMaxOldSpaceSize', () => {
  it('adds the flag when NODE_OPTIONS is empty', () => {
    expect(withMaxOldSpaceSize(undefined, 8192)).toBe('--max-old-space-size=8192');
    expect(withMaxOldSpaceSize('', 8192)).toBe('--max-old-space-size=8192');
  });

  it('appends next to existing flags', () => {
    expect(withMaxOldSpaceSize('--enable-source-maps', 8192)).toBe(
      '--enable-source-maps --max-old-space-size=8192',
    );
  });

  it('bumps a smaller heap and keeps a larger one', () => {
    expect(withMaxOldSpaceSize('--max-old-space-size=4096', 8192)).toBe(
      '--max-old-space-size=8192',
    );
    expect(withMaxOldSpaceSize('--max-old-space-size=16384', 8192)).toBe(
      '--max-old-space-size=16384',
    );
    expect(withMaxOldSpaceSize('--max_old_space_size=2048 --trace-gc', 8192)).toBe(
      '--max-old-space-size=8192 --trace-gc',
    );
  });
});

describe('applyAgentRunnerHeapEnv', () => {
  it('raises NODE_OPTIONS for every agent', () => {
    const agents: AgentKind[] = ['claude', 'codex', 'opencode', 'brightsy', 'cursor'];
    for (const agent of agents) {
      const env: NodeJS.ProcessEnv = {};
      applyAgentRunnerHeapEnv(env);
      expect(env.NODE_OPTIONS, agent).toBe(
        `--max-old-space-size=${AGENT_RUNNER_MAX_OLD_SPACE_MB}`,
      );
      expect(env.NODE_USE_SYSTEM_CA, agent).toBe('1');
    }
  });
});

describe('launchAgentProcess env', () => {
  const prev = { data: process.env.SIDEBOARD_APP_DATA, vault: process.env.SIDEBOARD_SECRET_VAULT };
  let root: string;

  afterEach(() => {
    delete process.env.BETA_TEST;
    process.env.SIDEBOARD_APP_DATA = prev.data;
    process.env.SIDEBOARD_SECRET_VAULT = prev.vault;
    if (prev.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
    if (prev.vault === undefined) delete process.env.SIDEBOARD_SECRET_VAULT;
    rmSync(root, { recursive: true, force: true });
  });

  it('does not let a key filtered from the env reach the agent from the parent process.env', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-agent-env-')));
    process.env.SIDEBOARD_APP_DATA = join(root, 'data');
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    const [alpha, beta] = ['alpha', 'beta'].map((name) => join(root, name));
    for (const dir of [join(alpha!, '.git'), join(beta!, '.git'), join(root, 'data')]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(root, 'data', 'workspaces.json'),
      JSON.stringify([
        { path: alpha, name: 'alpha', addedAt: 'x' },
        { path: beta, name: 'beta', addedAt: 'x' },
      ]),
    );
    saveEnvironmentPatch({ ALPHA_TEST: 'dummy-a', BETA_TEST: 'dummy-b' });
    process.env.BETA_TEST = 'dummy-b'; // in the parent, as if inherited
    const env = threadChildEnv({ repoPath: alpha!, worktreePath: alpha! });
    expect(env.BETA_TEST).toBeUndefined();
    const child = launchAgentProcess(
      { file: '/bin/sh', args: ['-c', 'printf "%s|%s" "$ALPHA_TEST" "$BETA_TEST"'], cwd: alpha! },
      env,
    );
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => (out += chunk.toString()));
    await child;
    expect(out).toBe('dummy-a|');
  });
});

