import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostPosture, linkGrant, parseLinkDescription } from './host-sprite.js';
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

  it('reads the array shape as the same services, `http` included, from the Sprite’s record', async () => {
    const routes = { [`${ROOT}/services`]: recorded.unversioned.services, [`${ROOT}/services/http`]: recorded.versioned['service.http'] };
    const want = [{ name: 'http', endpoint: { port: 8080, protocol: 'http' }, running: false }, link];
    expect(await client({ ...routes, [ROOT]: recorded.sprite }).api.listServices('sbsp-host')).toEqual(want);
    // The manifest alone is enough.
    expect(await client({ ...routes, [ROOT]: { service_manifest: recorded.sprite.service_manifest } }).api.listServices('sbsp-host')).toEqual(want);
  });

  it('has `hostPosture` report the same extra services from either shape, `http` never one', async () => {
    const sidecar = { endpoint: { port: 9000, protocol: 'tcp' } };
    const sprite = { ...recorded.sprite, services: { ...recorded.sprite.services, sidecar } };
    const grant = linkGrant('sbsp');
    const lines = async (services: unknown) => {
      const { api } = client({
        [ROOT]: sprite,
        [`${ROOT}/services`]: services,
        [`${ROOT}/checkpoints`]: [],
        '/v1/service-grants': { data: [{ id: grant.id, service_name: grant.service, source: { labels_all: grant.sourceLabels }, target: { labels_all: grant.targetLabels } }] },
      });
      return hostPosture(api, 'sbsp');
    };
    const want = ['sbsp-host runs services Sideboard did not define: sidecar.'];
    expect(await lines({ data: { ...recorded.versioned.services.data, sidecar } })).toEqual(want);
    expect(await lines(recorded.unversioned.services)).toEqual(want);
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
