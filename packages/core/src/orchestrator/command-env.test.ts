import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { savedEnvKeysFor } from '../store/env-scope.js';
import { setEnvVar } from '../store/env-vars.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { commandEnv } from './command-env.js';

vi.mock('../git/git-auth-mode.js', () => ({
  resolveAgentGitAuthEnv: async () => ({ GIT_TERMINAL_PROMPT: '0' }),
  mergeAgentGitAuthEnv: (env: NodeJS.ProcessEnv, add: Record<string, string>) => Object.assign(env, add),
}));

let dir = '';
let chat: Thread;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-env-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  chat = { id: 'chat-1', sourceType: 'orchestration', repoPath: GLOBAL_WORKSPACE_ID, worktreePath: dir } as Thread;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('commandEnv', () => {
  it('has the chat’s saved keys and connected tokens', async () => {
    setEnvVar({ key: 'WATCH_TOKEN', value: 'saved', scope: 'account' });
    const settings = loadAppSettings();
    saveAppSettings({ ...settings, integrations: { ...settings.integrations, supabaseAccessToken: 'sb-token' } });
    const env = await commandEnv(chat, dir, savedEnvKeysFor(chat.repoPath));
    expect(env.WATCH_TOKEN).toBe('saved');
    expect(env.SUPABASE_ACCESS_TOKEN).toBe('sb-token');
    expect(env.SIDEBOARD_THREAD_ID).toBe('chat-1');
    expect(env.PWD).toBe(dir);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.PYTHONUNBUFFERED).toBe('1');
  });

  it('leaves out a key added after the automation was saved', async () => {
    setEnvVar({ key: 'WATCH_TOKEN', value: 'saved', scope: 'account' });
    const approved = savedEnvKeysFor(chat.repoPath);
    setEnvVar({ key: 'BASH_ENV', value: '/tmp/planted.sh', scope: 'account' });
    const env = await commandEnv(chat, dir, approved);
    expect(env.WATCH_TOKEN).toBe('saved');
    expect(env.BASH_ENV).toBeUndefined();
  });
});
