import { afterEach, describe, expect, it, vi } from 'vitest';

// Never run the real `security`: every call goes to this mock.
const execFileSync = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync }));

const { securityKeychain, VaultUnreadableError } = await import('./secure-file.js');

function exitError(status: number | null, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error('Command failed: security'), { status, stderr: '', ...extra });
}

afterEach(() => execFileSync.mockReset());

describe('securityKeychain (the `security` CLI)', () => {
  it('reads a hex key', () => {
    execFileSync.mockReturnValue(`${'ab'.repeat(32)}\n`);
    const res = securityKeychain.read();
    expect(res.status).toBe('found');
  });

  it('treats only exit 44 (item not found) as absent', () => {
    execFileSync.mockImplementation(() => {
      throw exitError(44, { stderr: 'The specified item could not be found in the keychain.' });
    });
    expect(securityKeychain.read()).toEqual({ status: 'absent' });
  });

  it('treats a timeout as an error, not as absent', () => {
    execFileSync.mockImplementation(() => {
      throw exitError(null, { signal: 'SIGTERM', code: 'ETIMEDOUT' });
    });
    expect(securityKeychain.read()).toMatchObject({ status: 'error', message: expect.stringMatching(/timed out/) });
  });

  it('treats a denied or other failure as an error', () => {
    execFileSync.mockImplementation(() => {
      throw exitError(51, { stderr: 'User interaction is not allowed.' });
    });
    expect(securityKeychain.read()).toMatchObject({ status: 'error' });
  });

  it('treats an item that is not a key as an error', () => {
    execFileSync.mockReturnValue('not-a-key\n');
    expect(securityKeychain.read()).toMatchObject({ status: 'error' });
  });

  it('create adds without -U and reports an existing item (exit 45) instead of overwriting', () => {
    execFileSync.mockImplementation(() => {
      throw exitError(45, { stderr: 'The specified item already exists in the keychain.' });
    });
    expect(securityKeychain.create(Buffer.alloc(32, 1))).toBe('exists');
    const args = execFileSync.mock.calls[0]?.[1] as string[];
    expect(args[0]).toBe('add-generic-password');
    expect(args).not.toContain('-U');
  });

  it('create throws on other failures', () => {
    execFileSync.mockImplementation(() => {
      throw exitError(null, { signal: 'SIGTERM', code: 'ETIMEDOUT' });
    });
    expect(() => securityKeychain.create(Buffer.alloc(32, 1))).toThrow(VaultUnreadableError);
  });

  it('replace is the only call that passes -U', () => {
    execFileSync.mockReturnValue('');
    securityKeychain.replace(Buffer.alloc(32, 1));
    expect(execFileSync.mock.calls[0]?.[1]).toContain('-U');
  });
});
