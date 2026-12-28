import type { ServiceGrant, SpriteServiceDef, SpriteServiceInfo } from '../sprites/sprites-api.js';
import { FakeSpritesError, type FakeSprite, type FakeSprites, type FakeToken } from './fake-sprites.js';

/** An open connection through a grant (§21.24): it counts as a session on the caller, which keeps it awake. */
export type FakeLink = { source: string; target: string; service: string; grant: string; open: boolean };

/**
 * The fake platform's services, grants and links (docs/system/self-hosted-cloud.md
 * §21.24), as measured: a service's env is returned in plain text and is in every
 * checkpoint; only the org login lists, creates or deletes a grant (a restricted
 * token gets 403 `resource_unspecified`); a grant needs an explicit id (400
 * `invalid_id`); a target may be named by a built-in label (`sprite.sprite:<name>`);
 * deleting a grant ends the open links it admitted; an open link keeps its caller awake.
 */
export class FakeServicePlane {
  constructor(private readonly f: FakeSprites) {}

  readonly grants = new Map<string, ServiceGrant>();
  readonly links: FakeLink[] = [];

  listServices(t: FakeToken, name: string): SpriteServiceInfo[] {
    this.f.check(t, 'read', name);
    const s = this.f.get(name);
    return [...s.services].map(([n, v]) => ({ name: n, endpoint: v.def?.endpoint ? { ...v.def.endpoint } : n === 'http' ? { port: 8080, protocol: 'http' } : null, running: s.status === 'running' && v.running, ...(v.def?.description ? { description: v.def.description } : {}) }));
  }

  /** The definition with its env, as `GET /services/{name}` returns it (in plain text, measured). */
  serviceDef(name: string, service: string): SpriteServiceDef | null {
    return this.f.get(name).services.get(service)?.def ?? null;
  }

  putService(t: FakeToken, name: string, service: string, def: SpriteServiceDef): void {
    this.f.check(t, 'services', name);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(service) || service.startsWith('sprite')) throw new FakeSpritesError(400, { error: 'invalid service name' });
    if (service === 'http' && def.endpoint && (def.endpoint.port !== 8080 || def.endpoint.protocol !== 'http')) throw new FakeSpritesError(400, { error: 'the http service serves the URL on 8080' });
    const s = this.f.get(name);
    s.services.set(service, { def: { ...def, ...(def.env ? { env: { ...def.env } } : {}) }, running: s.status === 'running' });
  }

  restartService(t: FakeToken, name: string, service: string): void {
    this.f.check(t, 'services', name);
    const s = this.f.get(name);
    const svc = s.services.get(service);
    if (!svc) throw new FakeSpritesError(404, { error: 'service not found' });
    svc.running = s.status === 'running' && !this.startFails?.(s, service);
  }

  /** A service whose process does not stay up (a bad build): tests of `upgrade`'s way back. */
  startFails: ((sprite: FakeSprite, service: string) => boolean) | null = null;

  deleteService(t: FakeToken, name: string, service: string): void {
    this.f.check(t, 'services', name);
    if (service === 'http') throw new FakeSpritesError(409, { error: { code: 'default_service_required', message: 'http is the default service that routes the Sprite URL' } });
    this.f.get(name).services.delete(service);
  }

  /** Measured: listing, creating or deleting a grant with a restricted token is 403 `resource_unspecified`. */
  listGrants(t: FakeToken): ServiceGrant[] {
    this.f.orgOnly(t);
    return [...this.grants.values()].map((g) => ({ ...g, sourceLabels: [...g.sourceLabels], targetLabels: [...g.targetLabels] }));
  }

  createGrant(t: FakeToken, g: Partial<ServiceGrant>): ServiceGrant {
    this.f.orgOnly(t);
    if (!g.id || !/^[A-Za-z0-9_-]{1,64}$/.test(g.id)) throw new FakeSpritesError(400, { error: { code: 'invalid_id', message: 'Invalid id.' } });
    if (!g.service) throw new FakeSpritesError(400, { error: 'service_name is required' });
    const grant: ServiceGrant = { id: g.id, service: g.service, sourceLabels: [...(g.sourceLabels ?? [])], targetLabels: [...(g.targetLabels ?? [])], ...(g.description ? { description: g.description } : {}) };
    this.grants.set(`${grant.service}/${grant.id}`, grant);
    return grant;
  }

  deleteGrant(t: FakeToken, service: string, id: string): void {
    this.f.orgOnly(t);
    const key = `${service}/${id}`;
    if (!this.grants.delete(key)) throw new FakeSpritesError(404, { error: 'grant not found' });
    // Measured: an open connection the grant admitted ends within ~1.4 s of the delete.
    for (const l of this.links) if (l.open && l.grant === key) this.closeLink(l);
  }

  /** A Sprite's labels, with the built-in ones a grant may name (`sprite.sprite:<name>`, measured). */
  private labelsOf(s: FakeSprite): string[] {
    return [...s.labels, `sprite.sprite:${s.name}`, 'sprite.cluster:default'];
  }

  /**
   * The service proxy (§21.24): `source` opens a connection to `service` on `target`, as a workspace dialing
   * `<service>--<target>--default.sprite.internal`. Admitted only by a grant whose source labels the caller all
   * carries and whose target labels the target all carries; otherwise ECONNRESET (null). The open link is a
   * session on the caller, so it keeps the caller awake until it closes.
   */
  openLink(source: string, target: string, service: string): FakeLink | null {
    const src = this.f.get(source);
    const dst = this.f.sprites.get(target);
    if (src.status !== 'running' || !dst) return null;
    const def = dst.services.get(service)?.def;
    if (!def?.endpoint) return null;
    const srcLabels = this.labelsOf(src);
    const dstLabels = this.labelsOf(dst);
    const grant = [...this.grants.entries()].find(([, g]) => g.service === service && g.sourceLabels.every((l) => srcLabels.includes(l)) && g.targetLabels.every((l) => dstLabels.includes(l)));
    if (!grant) return null;
    const link: FakeLink = { source, target, service, grant: grant[0], open: true };
    this.links.push(link);
    src.sessions++;
    src.lastActivity = this.f.now();
    return link;
  }

  closeLink(l: FakeLink): void {
    if (!l.open) return;
    l.open = false;
    const src = this.f.sprites.get(l.source);
    if (src && src.sessions > 0) src.sessions--;
    if (src) src.lastActivity = this.f.now();
  }
}
