/**
 * What the renderer may ask the system to open. A URL from the page is only
 * http, https or mailto; System Settings is reached by a fixed pane id.
 */

const SECURITY_PANE = 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension';

const PRIVACY_PANES = {
  microphone: `${SECURITY_PANE}?Privacy_Microphone`,
  'speech-recognition': `${SECURITY_PANE}?Privacy_SpeechRecognition`,
} as const;

export function externalLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function registerExternalLinkIpc(
  ipc: { handle(channel: string, listener: (event: unknown, value: unknown) => unknown): void },
  openExternal: (url: string) => Promise<unknown>,
): void {
  ipc.handle('openExternal', async (_e, raw) => {
    const url = externalLinkUrl(raw);
    if (url) await openExternal(url);
  });
  ipc.handle('openPrivacySettings', async (_e, pane) => {
    if (typeof pane === 'string' && Object.hasOwn(PRIVACY_PANES, pane)) {
      await openExternal(PRIVACY_PANES[pane as keyof typeof PRIVACY_PANES]);
    }
  });
}
