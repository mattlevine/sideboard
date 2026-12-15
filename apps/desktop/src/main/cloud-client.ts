import { ipcMain, Notification, type BrowserWindow } from 'electron';
import { cloudSpecFor, cloudStackView, createWorkspaceInCloud, loadAppSettings, MacCloudAgent, remoteRelayUrl, setCloudWorkspaceCreator, setPhoneCloudEnroller, type MacCloudStatus } from '@sideboard-ai/core';

/**
 * The desktop's client role for a self-hosted cloud host
 * (docs/system/self-hosted-cloud.md §2.3, §9.4). Core's MacCloudAgent does the
 * work; this wires it to IPC, Needs you, and the phone's enrollment request.
 * It runs only when `sideboard cloud deploy` left ~/.sideboard/cloud/state.json.
 */
let agent: MacCloudAgent | null = null;
let notified = false;
let windowGetter: () => BrowserWindow | null = () => null;

function start(getWindow: () => BrowserWindow | null): void {
  agent?.stop();
  const settings = loadAppSettings().integrations;
  const token = settings.remoteAccountToken?.trim() ?? '';
  agent = new MacCloudAgent({
    relayUrl: remoteRelayUrl(settings.remoteRelayUrl),
    accountToken: token,
    onChange: (status: MacCloudStatus) => {
      getWindow()?.webContents.send('cloud:changed', status);
      if (status.view.kind === 'approve' && !notified && Notification.isSupported()) {
        notified = true;
        new Notification({ title: 'Approve your cloud host', body: `Code ${status.view.code}. Approve it in Needs you if it matches deploy.` }).show();
      }
    },
  });
  setPhoneCloudEnroller((publicKey, label) => agent!.enrollPhone(publicKey, label));
  // Where: Cloud and the Lead's create_workspace host:"cloud" both end here (§9.4).
  setCloudWorkspaceCreator((spec) => agent!.createWorkspace(spec));
  void agent.start();
}

export function registerCloudClientIpc(getWindow: () => BrowserWindow | null): void {
  windowGetter = getWindow;
  ipcMain.handle('getCloudStatus', () => agent?.status() ?? null);
  ipcMain.handle('listCloudCandidates', () => agent?.candidates() ?? []);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
  ipcMain.handle('approveCloudHost', (_e, ids: unknown, cloudOnly: unknown) =>
    agent ? agent.approve(strings(ids), strings(cloudOnly)) : { ok: false, message: 'No cloud host on this Mac.' },
  );
  ipcMain.handle('listCloudClients', () => agent?.clients() ?? []);
  ipcMain.handle('removeCloudClient', (_e, publicKey: string) => agent?.removeClient(String(publicKey)));
  ipcMain.handle('listCloudSecrets', () => agent?.cloudSecrets() ?? []);
  ipcMain.handle('revokeCloudSecret', (_e, id: string, version: number) => (agent ? agent.revoke(String(id), Number(version)) : 'not-recorded'));
  ipcMain.handle('getCloudStack', () => cloudStackView());
  ipcMain.handle('lockMyCloud', () => (agent ? agent.lockMyCloud() : null));
  ipcMain.handle('createCloudWorkspace', async (_e, input: { repoPath?: unknown; sourceType?: unknown; sourceRef?: unknown; title?: unknown }) => {
    const sourceType = input?.sourceType === 'pr' || input?.sourceType === 'ticket' ? input.sourceType : 'branch';
    const built = await cloudSpecFor({
      repoPath: String(input?.repoPath ?? ''),
      sourceType,
      sourceRef: String(input?.sourceRef ?? 'default'),
      ...(typeof input?.title === 'string' ? { title: input.title } : {}),
    });
    if (!built.ok) return { ok: false, reason: built.text };
    return createWorkspaceInCloud(built.spec);
  });
  start(getWindow);
}

/** Relay or sign-in changed: reconnect the client role too. */
export function restartCloudClient(): void {
  if (agent) start(windowGetter);
}
