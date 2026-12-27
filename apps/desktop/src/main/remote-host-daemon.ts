import {
  disconnectRemoteAccount,
  ensureRemoteHostCredentials,
  forgetRemoteAccountMac,
  listRemoteAccountMacs,
  listRemoteCloudHosts,
  saveRemotePhoneToken,
  isRemoteAccountLoginCancelled,
  loadAppSettings,
  remoteAccountHttpOrigin,
  remoteRelayUrl,
  runRemoteHost,
  startRemoteAccountLogin,
  toPublicAppSettings,
  updateIntegrationsSettings,
  type PublicAppSettings,
  type RelayAccountProvider,
  type RemoteAccountMac,
  type CloudHostRow,
  type RemoteHostStatus,
} from '@sideboard-ai/core';
import type { BrowserWindow } from 'electron';
import { syncConnectorHost } from './connector-host';
import { restartCloudClient } from './cloud-client';
import { runForgetRemoteMac } from './forget-remote-mac';
import { transcribeWavFile } from './speech-dictate';

let onActivity: () => void = () => {};
let onOpenWorktreeFile: NonNullable<Parameters<typeof runRemoteHost>[0]['onOpenWorktreeFile']> | null =
  null;
let onOpenArtifact: NonNullable<Parameters<typeof runRemoteHost>[0]['onOpenArtifact']> | null = null;

type PhoneOpenFile = NonNullable<Parameters<typeof runRemoteHost>[0]['onOpenWorktreeFile']>;
type PhoneOpenArtifact = NonNullable<Parameters<typeof runRemoteHost>[0]['onOpenArtifact']>;

function focusPhoneWindow(win: BrowserWindow | null): win is BrowserWindow {
  if (!win || win.isDestroyed()) return false;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return true;
}

export function bindPhoneOpenFile(fn: PhoneOpenFile): void {
  onOpenWorktreeFile = fn;
}

/** Unused by phone taps. The phone draws the file; focusing here would pull the desktop forward. */
export function showPhoneFile(win: BrowserWindow | null, request: Parameters<PhoneOpenFile>[0]): void {
  if (!focusPhoneWindow(win)) return;
  win.webContents.send('phone:open-file', request);
}

export function bindPhoneOpenArtifact(fn: PhoneOpenArtifact): void {
  onOpenArtifact = fn;
}

/** Unused by phone taps. The phone draws the artifact; focusing here would pull the desktop forward. */
export function showPhoneArtifact(win: BrowserWindow | null, request: Parameters<PhoneOpenArtifact>[0]): void {
  if (!focusPhoneWindow(win)) return;
  win.webContents.send('phone:open-artifact', request);
}

export function bindRemoteHostActivity(fn: () => void): void {
  onActivity = fn;
}

let remoteHostRunning = false;
let remoteConnected = false;
let remotePhoneConnected = false;
let remotePairingCode: string | null = null;
let remoteLastError: string | null = null;
let remoteLastLog: string | null = null;
let remoteAbort: AbortController | null = null;
let remoteRequestPair: (() => void) | null = null;
let remoteUpdateIdentity: ((deviceLabel: string) => void) | null = null;
const pairingWaiters = new Set<(code: string) => void>();

export function isRemoteHostRunning(): boolean {
  return remoteHostRunning;
}

export function readRemoteStatus(): RemoteHostStatus {
  const device = ensureRemoteHostCredentials();
  return {
    running: remoteHostRunning,
    connected: remoteConnected,
    deviceLabel: device.deviceLabel,
    phoneConnected: remotePhoneConnected,
    pairingCode: remotePairingCode,
    lastError: remoteLastError,
    lastLog: remoteLastLog,
  };
}

export function stopRemoteHost(): void {
  remoteAbort?.abort();
  remoteAbort = null;
  remoteRequestPair = null;
  remoteUpdateIdentity = null;
  pairingWaiters.clear();
  remoteHostRunning = false;
  remoteConnected = false;
  remotePhoneConnected = false;
  remotePairingCode = null;
  onActivity();
}

function activeRelayUrl(): string {
  return remoteRelayUrl(loadAppSettings().integrations.remoteRelayUrl);
}

export function startRemoteHost(): void {
  if (remoteAbort) return;
  let creds: ReturnType<typeof ensureRemoteHostCredentials>;
  try {
    creds = ensureRemoteHostCredentials();
  } catch (err) {
    // Unreadable vault: stay off rather than mint a new Mac identity over it.
    remoteLastError = `remote error: ${err instanceof Error ? err.message : String(err)}`;
    remoteLastLog = remoteLastError;
    return;
  }
  const ac = new AbortController();
  remoteAbort = ac;
  remoteHostRunning = true;
  remoteLastError = null;
  remoteLastLog = 'Starting phone remote…';
  onActivity();
  const handle = runRemoteHost({
    url: activeRelayUrl(),
    deviceId: creds.deviceId,
    deviceLabel: creds.deviceLabel,
    hostSecret: creds.hostSecret,
    hostPrivateKey: creds.hostPrivateKey,
    phoneToken: creds.phoneToken,
    onPhoneToken: saveRemotePhoneToken,
    accountToken: loadAppSettings().integrations.remoteAccountToken,
    signal: ac.signal,
    onPairingCode: (code) => {
      remotePairingCode = code;
      if (!code) return;
      for (const waiter of pairingWaiters) waiter(code);
      pairingWaiters.clear();
      onActivity();
    },
    onStatus: (status) => {
      const phoneChanged = remotePhoneConnected !== status.phoneConnected;
      remoteConnected = status.connected;
      remotePhoneConnected = status.phoneConnected;
      if (status.phoneConnected) remotePairingCode = null;
      if (phoneChanged) onActivity();
    },
    onLog: (line) => {
      remoteLastLog = line;
      if (line.startsWith('remote error:')) remoteLastError = line;
      else if (line.startsWith('Remote connected') || line.startsWith('phone joined')) {
        remoteLastError = null;
      }
    },
    transcribeWav: (wavBase64) => transcribeWavFile(Buffer.from(wavBase64, 'base64')),
    onOpenWorktreeFile: (request) => onOpenWorktreeFile?.(request),
    onOpenArtifact: (request) => onOpenArtifact?.(request),
  });
  remoteRequestPair = () => handle.requestPairingCode();
  remoteUpdateIdentity = (label) => handle.updateIdentity(label);
}

export function restartRemoteHost(): void {
  stopRemoteHost();
  startRemoteHost();
  // Sign-in, sign-out, and a relay switch all land here: the public MCP address follows the account.
  syncConnectorHost();
  restartCloudClient();
}

export function refreshRemoteDeviceLabel(): void {
  const creds = ensureRemoteHostCredentials();
  if (remoteUpdateIdentity) remoteUpdateIdentity(creds.deviceLabel);
  else startRemoteHost();
}

export function requestRemotePairing(): Promise<RemoteHostStatus> {
  const previous = remotePairingCode;
  if (!remoteRequestPair) return Promise.resolve(readRemoteStatus());
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      pairingWaiters.delete(onCode);
      resolve(readRemoteStatus());
    };
    const onCode = (code: string) => {
      if (code !== previous) finish();
    };
    const timer = setTimeout(finish, 5000);
    pairingWaiters.add(onCode);
    remoteRequestPair?.();
    if (remotePairingCode && remotePairingCode !== previous) finish();
  });
}

let remoteAccountAbort: AbortController | null = null;

export async function signInRemoteAccount(
  provider: RelayAccountProvider,
  openUrl: (url: string) => void | Promise<void>,
): Promise<PublicAppSettings> {
  remoteAccountAbort?.abort();
  const ac = new AbortController();
  remoteAccountAbort = ac;
  try {
    const session = await startRemoteAccountLogin({
      provider,
      openUrl,
      origin: remoteAccountHttpOrigin(activeRelayUrl()),
      signal: ac.signal,
    });
    const saved = updateIntegrationsSettings({
      remoteAccountToken: session.credential,
      remoteAccountEmail: session.email,
    });
    restartRemoteHost();
    return toPublicAppSettings(saved);
  } catch (err) {
    if (isRemoteAccountLoginCancelled(err)) throw new Error('Sign-in cancelled');
    throw err;
  } finally {
    if (remoteAccountAbort === ac) remoteAccountAbort = null;
  }
}

export async function listSignedInRemoteMacs(): Promise<Array<RemoteAccountMac & { thisMac: boolean }>> {
  const token = loadAppSettings().integrations.remoteAccountToken?.trim() ?? '';
  if (!token) return [];
  const macs = await listRemoteAccountMacs({
    accountToken: token,
    origin: remoteAccountHttpOrigin(activeRelayUrl()),
  });
  const { deviceId } = ensureRemoteHostCredentials();
  return macs.map((mac) => ({ ...mac, thisMac: mac.deviceId === deviceId }));
}

/** The account's cloud host (self-hosted-cloud.md §5.1). Empty when signed out. */
export async function listSignedInCloudHosts(): Promise<CloudHostRow[]> {
  const token = loadAppSettings().integrations.remoteAccountToken?.trim() ?? '';
  if (!token) return [];
  return listRemoteCloudHosts({ accountToken: token, origin: remoteAccountHttpOrigin(activeRelayUrl()) });
}

/** Drop one Mac on the relay. This Mac also signs out, so it does not register again. */
export async function forgetSignedInRemoteMac(deviceId: string): Promise<PublicAppSettings> {
  const id = deviceId.trim();
  const token = loadAppSettings().integrations.remoteAccountToken?.trim() ?? '';
  if (!token) throw new Error('sign in required');
  if (!id) throw new Error('Mac not found');
  const self = ensureRemoteHostCredentials().deviceId === id;
  return runForgetRemoteMac({
    self,
    stopHost: stopRemoteHost,
    startHost: startRemoteHost,
    forget: () =>
      forgetRemoteAccountMac({
        accountToken: token,
        deviceId: id,
        origin: remoteAccountHttpOrigin(activeRelayUrl()),
      }),
    signOut: () => signOutRemoteAccount(),
    settings: () => toPublicAppSettings(loadAppSettings()),
  });
}

export async function signOutRemoteAccount(): Promise<PublicAppSettings> {
  const token = loadAppSettings().integrations.remoteAccountToken;
  if (token) {
    try {
      await disconnectRemoteAccount({
        accountToken: token,
        origin: remoteAccountHttpOrigin(activeRelayUrl()),
      });
    } catch {
      // The local credential still has to go, even if the relay is unreachable.
    }
  }
  const saved = updateIntegrationsSettings({
    remoteAccountToken: null,
    remoteAccountEmail: null,
  });
  restartRemoteHost();
  return toPublicAppSettings(saved);
}
