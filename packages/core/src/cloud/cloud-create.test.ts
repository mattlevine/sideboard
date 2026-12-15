import { afterEach, describe, expect, it } from 'vitest';
import { createAgentRpcDispatcher } from '../agent-rpc/handlers.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';

/** Nothing in the app sets the preview switch until S2's fixture passes; tests write it directly. */
function preview(on: boolean): void {
  const s = loadAppSettings();
  saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: on } });
}
import { parseCloudSpec, setCloudWorkspaceCreator } from './cloud-create.js';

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
});
