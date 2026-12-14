import { describe, expect, it } from 'vitest';
import { resolveCloudHostImage } from './images.js';

describe('pinning the cloud host image by digest (T10)', () => {
  it('turns a release tag into repo@sha256 through the registry API', async () => {
    const digest = `sha256:${'e3'.repeat(32)}`;
    const seen: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${String(url)}`);
      if (String(url).includes('/token')) return new Response(JSON.stringify({ token: 'anon' }));
      return new Response(null, { status: 200, headers: { 'docker-content-digest': digest } });
    }) as typeof fetch;
    expect(await resolveCloudHostImage('0.1.392', { repo: 'o/sideboard-cloud-host', fetchImpl })).toBe(`ghcr.io/o/sideboard-cloud-host@${digest}`);
    expect(seen[1]).toBe('HEAD https://ghcr.io/v2/o/sideboard-cloud-host/manifests/0.1.392');
  });

  it('refuses a release with no image, or no digest', async () => {
    const fetchImpl = (async (url: string | URL) =>
      String(url).includes('/token') ? new Response('{"token":"a"}') : new Response(null, { status: 404 })) as typeof fetch;
    await expect(resolveCloudHostImage('0.1.1', { repo: 'o/x', fetchImpl })).rejects.toThrow('No cloud host image');
    await expect(resolveCloudHostImage('latest', { fetchImpl })).rejects.toThrow('Not a release version');
  });
});
