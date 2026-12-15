import { afterEach, describe, expect, it } from 'vitest';
import { createAgentRpcDispatcher } from '../agent-rpc/handlers.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';

/** Nothing in the app sets the preview switch until S2's fixture passes; tests write it directly. */
function preview(on: boolean): void {
  const s = loadAppSettings();
  saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: on } });
}
import { createCloudFromDraft, parseCloudSpec, setCloudWorkspaceCreator } from './cloud-create.js';
import { createCloudFromPhone } from '../remote/phone-cloud-create.js';

/**
 * Where: Cloud and `create_workspace host: "cloud"` (docs/system/self-hosted-cloud.md
 * §9.4): one agent-RPC method the desktop answers with its cloud client,
 * behind the preview switch, carrying only the spec's fields (T12d).
 */
describe('cloud.createWorkspace', () => {
  const call = (params: unknown) => createAgentRpcDispatcher()['cloud.createWorkspace']!(params, { cwd: '/', notify: () => {} });
  afterEach(() => setCloudWorkspaceCreator(null));

  it('is off until Settings → Advanced → Cloud workspaces (preview) is on', async () => {
    preview(false);
    setCloudWorkspaceCreator(async () => ({ ok: true, workspaceId: 'ws_x' }));
    expect(await call({ project: '/p', repo: 'o/r', branch: 'b', harness: 'claude' })).toMatchObject({ ok: false, reason: expect.stringMatching(/Cloud workspaces are off/) });
  });

  it('sends only the spec’s fields, and refuses anything else (S2 check 38, partial: the create path only; local workspaces never reach a cloud operation, and archive’s durable copy is not built)', async () => {
    preview(true);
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

  it('says so when this Mac has no cloud host', async () => {
    preview(true);
    expect(await call({ project: '/p', repo: 'o/r', harness: 'claude' })).toMatchObject({ ok: false, reason: expect.stringMatching(/No cloud host/) });
  });

  it('11. New workspace in the cloud carries the prompt and agent, and refuses attachments or another agent instead of dropping them', async () => {
    preview(true);
    const seen: { spec: unknown; prompt?: string }[] = [];
    setCloudWorkspaceCreator(async (spec, opts) => {
      seen.push({ spec, ...(opts.prompt ? { prompt: opts.prompt } : {}) });
      return { ok: true, workspaceId: 'ws_x' };
    });
    const build = async () => ({ ok: true as const, spec: { project: '/p', repo: 'o/r', branch: 'b', title: 'T' } });
    expect(await createCloudFromDraft({ prompt: 'fix it', agent: 'codex', attachments: 0 }, build)).toEqual({ ok: true, workspaceId: 'ws_x' });
    expect(seen).toEqual([{ spec: { project: '/p', repo: 'o/r', branch: 'b', title: 'T', harness: 'codex' }, prompt: 'fix it' }]);
    expect(await createCloudFromDraft({ prompt: 'x', agent: 'claude', attachments: 2 }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/Attachments stay on this Mac/) });
    expect(await createCloudFromDraft({ prompt: 'x', agent: 'opencode' }, build)).toMatchObject({ ok: false, reason: expect.stringMatching(/Claude or Codex/) });
    expect(seen.length).toBe(1);
    // The phone's command: files or links refuse it; the prompt and agent go with it.
    expect(await createCloudFromPhone({ repoPath: '/nonexistent', prompt: 'p', files: [{}] })).toMatchObject({ op: 'error', message: expect.stringMatching(/Attachments/) });
    expect(seen.length).toBe(1);
  });
});
