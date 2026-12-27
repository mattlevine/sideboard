import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseLinkDescription } from './host-sprite.js';
import { spriteFromRecord, SpritesHttp } from './sprites-http.js';

/** The services parser against responses recorded from a live host Sprite (both shapes of the list). */

const recorded = JSON.parse(readFileSync(new URL('./sprites-services.recorded.json', import.meta.url), 'utf8'));
const ROOT = '/v1/sprites/sbsp-host';
const link = { name: 'link', endpoint: { port: 8791, protocol: 'tcp' }, running: true, description: recorded.versioned.services.data.link.description };

afterEach(() => vi.unstubAllGlobals());

/** A client whose GETs answer from `routes`; anything else is a 404. `calls` lists the paths asked for. */
function client(routes: Record<string, unknown>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    return path in routes ? new Response(JSON.stringify(routes[path])) : new Response('{"error":"service not found"}', { status: 404 });
  });
  return { api: new SpritesHttp('t', 'http://sprites.test'), calls };
}

describe('SpritesHttp.listServices', () => {
  it('reads what runs from each service when the list has no `runtime`', async () => {
    const { api } = client({
      [`${ROOT}/services`]: recorded.versioned.services,
      [`${ROOT}/services/link`]: recorded.versioned['service.link'],
      [`${ROOT}/services/http`]: recorded.versioned['service.http'],
    });
    const list = await api.listServices('sbsp-host');
    expect(list).toEqual([{ name: 'http', endpoint: { port: 8080, protocol: 'http' }, running: false }, link]);
    expect(parseLinkDescription(list[1]!.description)?.release).toBe('0.1.400');
  });

  it('reads the array shape, with the description and endpoint from the Sprite', async () => {
    const { api } = client({ [`${ROOT}/services`]: recorded.unversioned.services, [ROOT]: recorded.sprite });
    expect(await api.listServices('sbsp-host')).toEqual([link]);
    // The manifest alone is enough.
    const only = client({ [`${ROOT}/services`]: recorded.unversioned.services, [ROOT]: { service_manifest: recorded.sprite.service_manifest } });
    expect(await only.api.listServices('sbsp-host')).toEqual([link]);
  });

  it('keeps reading `runtime` from a list that has it, with no further requests', async () => {
    const { api, calls } = client({ [`${ROOT}/services`]: { data: { link: { ...recorded.versioned.services.data.link, runtime: { running: true } } } } });
    expect(await api.listServices('sbsp-host')).toEqual([link]);
    expect(calls).toEqual([`${ROOT}/services`]);
  });

  it('counts a service that went away since the list as not running', async () => {
    const { api } = client({ [`${ROOT}/services`]: { data: { link: recorded.versioned.services.data.link } } });
    expect(await api.listServices('sbsp-host')).toEqual([{ ...link, running: false }]);
  });

  it('reads the recorded Sprite record', () => {
    expect(spriteFromRecord(recorded.sprite)).toMatchObject({ name: 'sbsp-host', status: 'running', spendLimitCents: 2000, config: { autoIdle: false }, url: { auth: 'sprite', privateAccess: 'admins' }, createdAt: 1798404810601 });
  });
});
