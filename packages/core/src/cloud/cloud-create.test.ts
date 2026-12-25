import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentRpcDispatcher } from '../agent-rpc/handlers.js';

import { createCloudFromDraft, parseCloudSpec, setCloudWorkspaceCreator } from './cloud-create.js';
import { createCloudFromPhone } from '../remote/phone-cloud-create.js';
import { approvedHost, deployedHost } from './testing/host-state.js';

/**
 * Where: Cloud and `create_workspace host: "cloud"` (docs/system/self-hosted-cloud.md
 * §9.4): one agent-RPC method the desktop answers with its cloud client,
 * only once this Mac approved a host, carrying only the spec's fields (T12d).
 */
describe('cloud.createWorkspace', () => {
  const call = (params: unknown) => createAgentRpcDispatcher()['cloud.createWorkspace']!(params, { cwd: '/', notify: () => {} });
  let cloudDir = '';
  beforeEach(() => {
    cloudDir = mkdtempSync(join(tmpdir(), 'cloud-create-'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', cloudDir);
  });
  afterEach(() => {
    setCloudWorkspaceCreator(null);
    vi.unstubAllEnvs();
    rmSync(cloudDir, { recursive: true, force: true });
  });

  it('is refused until this Mac has approved a cloud host', async () => {
    deployedHost(); // deployed, not approved
    setCloudWorkspaceCreator(async () => ({ ok: true, workspaceId: 'ws_x' }));
    expect(await call({ project: '/p', repo: 'o/r', branch: 'b', harness: 'claude' })).toMatchObject({ ok: false, reason: expect.stringMatching(/No approved cloud host/) });
  });

  it('sends only the spec’s fields, and refuses anything else (S2 check 38)', async () => {
    approvedHost();
    const seen: unknown[] = [];
    setCloudWorkspaceCreator(async (spec) => {
      seen.push(spec);
      return { ok: true, workspaceId: 'ws_x' };
    });
    expect(await call({ project: '/p', repo: 'o/r', branch: 'b', harness: 'claude', transcript: 'SBX_CANARY_local' })).toMatchObject({ ok: false, reason: expect.stringMatching(/unexpected fields: transcript/) });
    expect(seen).toEqual([]);
    expect(await call({ project: '/p', repo: 'o/r', branch: 'b', title: 'T', harness: 'claude' })).toEqual({ ok: true, workspaceId: 'ws_x' });
    expect(seen).toEqual([{ project: '/p', repo: 'o/r', branch: 'b', title: 'T', harness: 'claude' }]);
    expect(parseCloudSpec({ project: '/p', repo: 'not a repo' })).toMatch(/owner\/name/);
  });

  it('says so when this Mac has no cloud host, or the desktop is not there to hold the connection', async () => {
    expect(await call({ project: '/p', repo: 'o/r', harness: 'claude' })).toMatchObject({ ok: false, reason: expect.stringMatching(/No approved cloud host/) });
    approvedHost();
    expect(await call({ project: '/p', repo: 'o/r', harness: 'claude' })).toMatchObject({ ok: false, reason: expect.stringMatching(/desktop holds the connection/) });
  });

  it('11. New workspace in the cloud carries the prompt and agent, and refuses attachments or another agent instead of dropping them', async () => {
    approvedHost();
    const seen: { spec: unknown; prompt?: string }[] = [];
    setCloudWorkspaceCreator(async (spec, opts) => {
      seen.push({ spec, ...(opts.prompt ? { prompt: opts.prompt } : {}) });
      return { ok: true, workspaceId: 'ws_x' };
    });
    const build = async () => ({ ok: true as const, spec: { project: '/p', repo: 'o/r', branch: 'b', title: 'T' } });
    expect(await createCloudFromDraft({ prompt: 'fix it', agent: 'codex', attachments: 0 }, build)).toEqual({ ok: true, workspaceId: 'ws_x' });
    expect(seen).toEqual([{ spec: { project: '/p', repo: 'o/r', branch: 'b', title: 'T', harness: 'codex' }, prompt: 'fix it' }]);
    expect(await createCloudFromDraft({ prompt: 'x', agent: 'claude', attachments: 2 }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/Attachments stay on this Mac/) });
    // H0: any agent may be named; one that has not shipped is refused with its reason, and nothing is created.
    expect(await createCloudFromDraft({ prompt: 'x', agent: 'opencode' }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/OpenCode does not run in the cloud yet.*run on your Mac/) });
    expect(seen.length).toBe(1);
    // The phone's command: files or links refuse it; the prompt and agent go with it.
    expect(await createCloudFromPhone({ repoPath: '/nonexistent', prompt: 'p', files: [{}] })).toMatchObject({ op: 'error', message: expect.stringMatching(/Attachments/) });
    expect(seen.length).toBe(1);
  });
});
