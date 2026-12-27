import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIGHTSY_AUTH_BACKOFF_MS,
  BRIGHTSY_AUTH_RETRY_WAIT_MS,
  BRIGHTSY_AUTH_WAIT_MS,
  BRIGHTSY_OAUTH_CLIENT_ID,
  BRIGHTSY_OAUTH_REDIRECT,
  BRIGHTSY_TOKEN_TIMEOUT_MS,
  brightsyAccessTokenNeedsRefresh,
  ensureBrightsyLocalConfigFresh,
  ensureBrightsyOAuthClientId,
  refreshBrightsyAccessToken,
  registerBrightsyOAuthClient,
  resetBrightsyAuthBackoff,
} from './oauth.js';

describe('brightsyAccessTokenNeedsRefresh', () => {
  it('refreshes when expiry is missing or invalid', () => {
    expect(brightsyAccessTokenNeedsRefresh(undefined)).toBe(true);
    expect(brightsyAccessTokenNeedsRefresh(0)).toBe(true);
    expect(brightsyAccessTokenNeedsRefresh(Number.NaN)).toBe(true);
  });

  it('refreshes within 60s of expiry', () => {
    const now = 1_000_000;
    expect(brightsyAccessTokenNeedsRefresh(now + 30_000, now)).toBe(true);
    expect(brightsyAccessTokenNeedsRefresh(now + 120_000, now)).toBe(false);
  });
});

describe('refreshBrightsyAccessToken', () => {
  it('posts the refresh grant and returns the new tokens', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      }),
    });
    const grant = await refreshBrightsyAccessToken({
      endpoint: 'https://brightsy.ai/',
      refreshToken: 'old-refresh',
      clientId: 'brightsy-cli',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(grant?.access_token).toBe('new-access');
    expect(grant?.refresh_token).toBe('new-refresh');
    expect(grant?.expires_at).toBeGreaterThan(Date.now());
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).toContain('grant_type=refresh_token');
    expect(String(init.body)).toContain('refresh_token=old-refresh');
    expect(String(init.body)).toContain('client_id=brightsy-cli');
  });

  it('defaults to the Sideboard DCR client id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'new-access', expires_in: 60 }),
    });
    await refreshBrightsyAccessToken({
      endpoint: 'https://brightsy.ai',
      refreshToken: 'old-refresh',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(String(init.body)).toContain(`client_id=${BRIGHTSY_OAUTH_CLIENT_ID}`);
  });

  it('returns null when the server rejects the grant', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    await expect(
      refreshBrightsyAccessToken({
        endpoint: 'https://brightsy.ai',
        refreshToken: 'dead',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBeNull();
  });
});

describe('ensureBrightsyLocalConfigFresh', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-brightsy-home-'));
    mkdirSync(join(home, '.brightsy'), { recursive: true });
    vi.stubEnv('BRIGHTSY_CONFIG', join(home, '.brightsy', 'config.json'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('refreshes ~/.brightsy when expires_at is missing', async () => {
    writeFileSync(
      process.env.BRIGHTSY_CONFIG!,
      JSON.stringify({
        access_token: 'stale',
        refresh_token: 'r1',
        account_id: 'acct',
        endpoint: 'https://brightsy.ai',
      }),
    );
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: 'fresh',
        refresh_token: 'r2',
        expires_in: 3600,
      }),
    });
    const next = await ensureBrightsyLocalConfigFresh({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(next?.access_token).toBe('fresh');
    expect(next?.refresh_token).toBe('r2');
    const saved = JSON.parse(readFileSync(process.env.BRIGHTSY_CONFIG!, 'utf8')) as {
      access_token: string;
    };
    expect(saved.access_token).toBe('fresh');
  });

  it('skips the network when the access token is still fresh', async () => {
    writeFileSync(
      process.env.BRIGHTSY_CONFIG!,
      JSON.stringify({
        access_token: 'ok',
        refresh_token: 'r1',
        account_id: 'acct',
        expires_at: Date.now() + 10 * 60_000,
      }),
    );
    const fetchImpl = vi.fn();
    const next = await ensureBrightsyLocalConfigFresh({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(next?.access_token).toBe('ok');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('registers a public client via DCR then refreshes with that id', async () => {
    writeFileSync(
      process.env.BRIGHTSY_CONFIG!,
      JSON.stringify({
        access_token: 'stale',
        refresh_token: 'r1',
        account_id: 'acct',
        endpoint: 'https://brightsy.ai',
      }),
    );
    const fetchImpl = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith('/oauth/register')) {
        return {
          ok: true,
          json: async () => ({ client_id: 'sideboard-dcr' }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          access_token: 'fresh',
          refresh_token: 'r2',
          expires_in: 3600,
        }),
      };
    });
    const next = await ensureBrightsyLocalConfigFresh({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(next?.oauth_client_id).toBe('sideboard-dcr');
    expect(next?.access_token).toBe('fresh');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [registerUrl, registerInit] = fetchImpl.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(registerUrl).toBe('https://brightsy.ai/oauth/register');
    const registered = JSON.parse(String(registerInit.body)) as {
      client_id: string;
      grant_types: string[];
      token_endpoint_auth_method: string;
      redirect_uris: string[];
    };
    expect(registered.client_id).toBe(BRIGHTSY_OAUTH_CLIENT_ID);
    expect(registered.grant_types).toEqual(['authorization_code', 'refresh_token']);
    expect(registered.token_endpoint_auth_method).toBe('none');
    expect(registered.redirect_uris).toEqual([BRIGHTSY_OAUTH_REDIRECT]);
    const [, tokenInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(String(tokenInit.body)).toContain('client_id=sideboard-dcr');
  });
});

describe('registerBrightsyOAuthClient', () => {
  it('posts RFC 7591 metadata and returns the issued client_id', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ client_id: 'sideboard' }),
    });
    const reg = await registerBrightsyOAuthClient({
      endpoint: 'https://brightsy.ai/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(reg?.client_id).toBe('sideboard');
    expect(await ensureBrightsyOAuthClientId({
      endpoint: 'https://brightsy.ai',
      clientId: 'already-there',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).toBe('already-there');
  });
});

describe('when the Brightsy auth endpoint is down', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'sb-brightsy-down-'));
    vi.stubEnv('BRIGHTSY_CONFIG', join(home, 'config.json'));
    resetBrightsyAuthBackoff();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetBrightsyAuthBackoff();
    rmSync(home, { recursive: true, force: true });
  });

  const refresh = (fetchImpl: unknown) =>
    refreshBrightsyAccessToken({
      endpoint: 'https://brightsy.ai',
      refreshToken: 'r1',
      fetchImpl: fetchImpl as typeof fetch,
    });

  /** A token endpoint that answers `r2` after `ms`. */
  const answerAfter = (ms: number) =>
    vi.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: true,
                json: async () => ({
                  access_token: 'late',
                  refresh_token: 'r2',
                  expires_in: 3600,
                }),
              }),
            ms,
          ),
        ),
    );

  it('stops waiting, abandons much later, then backs off and waits less', async () => {
    const fetchImpl = vi.fn(
      (_url: string, _init: RequestInit) => new Promise<Response>(() => {}),
    );
    const first = expect(refresh(fetchImpl)).rejects.toThrow(/no response yet/);
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    await first;
    const signal = fetchImpl.mock.calls[0]![1].signal!;
    expect(signal.aborted).toBe(false);

    // Still out: no second send of the same token, and no more waiting.
    const again = expect(refresh(fetchImpl)).rejects.toThrow(/no response yet/);
    await vi.advanceTimersByTimeAsync(0);
    await again;
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BRIGHTSY_TOKEN_TIMEOUT_MS);
    expect(signal.aborted).toBe(true);
    await expect(refresh(fetchImpl)).rejects.toThrow(/not retrying yet/);

    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_BACKOFF_MS);
    const retry = expect(refresh(fetchImpl)).rejects.toThrow(/no response yet/);
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_RETRY_WAIT_MS);
    await retry;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('saves a grant that arrives after the caller gave up', async () => {
    const save = vi.fn();
    const slow = expect(
      refreshBrightsyAccessToken({
        endpoint: 'https://brightsy.ai',
        refreshToken: 'r1',
        fetchImpl: answerAfter(20_000) as unknown as typeof fetch,
        save,
      }),
    ).rejects.toThrow(/no response yet/);
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    await slow;
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ refresh_token: 'r2' }));
  });

  it('sends a refresh token once for concurrent callers', async () => {
    const fetchImpl = answerAfter(100);
    const both = Promise.all([refresh(fetchImpl), refresh(fetchImpl)]);
    await vi.advanceTimersByTimeAsync(100);
    expect((await both).map((g) => g?.refresh_token)).toEqual(['r2', 'r2']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('backs off after a server error', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    await expect(refresh(fetchImpl)).resolves.toBeNull();
    await expect(refresh(fetchImpl)).rejects.toThrow(/not retrying yet/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('writes a late grant to ~/.brightsy, but not over a newer sign-in', async () => {
    const file = process.env.BRIGHTSY_CONFIG!;
    const write = (refresh_token: string) =>
      writeFileSync(
        file,
        JSON.stringify({
          access_token: 'stored',
          refresh_token,
          account_id: 'acct',
          oauth_client_id: 'dcr',
        }),
      );
    const read = () => JSON.parse(readFileSync(file, 'utf8')) as { refresh_token: string };
    const fetchImpl = answerAfter(20_000) as unknown as typeof fetch;

    write('r1');
    const first = ensureBrightsyLocalConfigFresh({ fetchImpl });
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    expect((await first)?.access_token).toBe('stored');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read().refresh_token).toBe('r2');

    resetBrightsyAuthBackoff();
    write('r3');
    const second = ensureBrightsyLocalConfigFresh({ fetchImpl });
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    await second;
    write('signed-in-again');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(read().refresh_token).toBe('signed-in-again');
  });

  it('gives up on a response body that never arrives', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: () => new Promise(() => {}),
    });
    const hung = expect(refresh(fetchImpl)).rejects.toThrow(/no response yet/);
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    await hung;
  });

  it('bounds client registration too', async () => {
    const hung = expect(
      registerBrightsyOAuthClient({
        endpoint: 'https://brightsy.ai',
        fetchImpl: (() => new Promise<Response>(() => {})) as typeof fetch,
      }),
    ).rejects.toThrow(/oauth\/register/);
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    await hung;
  });

  it.each([
    ['never resolves', () => new Promise<Response>(() => {})],
    ['rejects', () => Promise.reject(new TypeError('fetch failed'))],
  ])('keeps the stored ~/.brightsy session when fetch %s', async (_name, impl) => {
    writeFileSync(
      process.env.BRIGHTSY_CONFIG!,
      JSON.stringify({
        access_token: 'stored',
        refresh_token: 'r1',
        account_id: 'acct',
        oauth_client_id: 'dcr',
      }),
    );
    const next = ensureBrightsyLocalConfigFresh({
      fetchImpl: vi.fn(impl) as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(BRIGHTSY_AUTH_WAIT_MS);
    expect((await next)?.access_token).toBe('stored');
  });
});
