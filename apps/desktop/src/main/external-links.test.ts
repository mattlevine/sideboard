import { describe, expect, it, vi } from 'vitest';
import { externalLinkUrl, registerExternalLinkIpc } from './external-links';

function ipc() {
  const handlers = new Map<string, (event: unknown, value: unknown) => unknown>();
  const openExternal = vi.fn(async (_url: string) => {});
  registerExternalLinkIpc({ handle: (channel, listener) => handlers.set(channel, listener) }, openExternal);
  return { openExternal, call: (channel: string, value: unknown) => handlers.get(channel)!({}, value) };
}

describe('openExternal', () => {
  it('opens http, https and mailto', async () => {
    const { call, openExternal } = ipc();
    await call('openExternal', ' https://example.com/a ');
    await call('openExternal', 'http://localhost:3000');
    await call('openExternal', 'mailto:a@example.com');
    expect(openExternal.mock.calls.map(([url]) => url)).toEqual([
      'https://example.com/a',
      'http://localhost:3000/',
      'mailto:a@example.com',
    ]);
  });

  it('opens nothing else, System Settings included', async () => {
    const { call, openExternal } = ipc();
    for (const value of [
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility',
      'file:///Applications',
      'vscode://file/etc/passwd',
      'javascript:alert(1)',
      'example.com',
      '',
      undefined,
      { url: 'https://example.com' },
    ]) {
      await call('openExternal', value);
    }
    expect(openExternal).not.toHaveBeenCalled();
    expect(externalLinkUrl('X-APPLE.SYSTEMPREFERENCES:x')).toBeNull();
  });
});

describe('openPrivacySettings', () => {
  it('opens a known pane by id', async () => {
    const { call, openExternal } = ipc();
    await call('openPrivacySettings', 'microphone');
    await call('openPrivacySettings', 'speech-recognition');
    expect(openExternal.mock.calls.map(([url]) => url)).toEqual([
      expect.stringMatching(/^x-apple\.systempreferences:.*\?Privacy_Microphone$/),
      expect.stringMatching(/^x-apple\.systempreferences:.*\?Privacy_SpeechRecognition$/),
    ]);
  });

  it('takes no URL and no unknown id', async () => {
    const { call, openExternal } = ipc();
    for (const value of ['x-apple.systempreferences:com.apple.preference', 'toString', '__proto__', 1, undefined]) {
      await call('openPrivacySettings', value);
    }
    expect(openExternal).not.toHaveBeenCalled();
  });
});
