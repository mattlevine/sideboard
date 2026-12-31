import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OptionalServiceId } from '../../integrations/optional-services.js';
import { canonicalJson, toB64url, utf8 } from '../encoding.js';
import { SIGN_DOMAIN, signWith, verifySignature } from '../keys.js';
import { BEARER_PREFIX, MACHINE_TOKEN_PREFIX, PLACEHOLDER_PREFIX, type Lease, type LaunchBinding, type SignedLease } from '../workspace/wire.js';

/**
 * Per-launch bearers (docs/system/self-hosted-cloud.md §2.4, §2.6). The cloud
 * host makes one with each launch's env; uid `agent` holds it and sends it
 * through the egress proxy to 8791 (MCP in S3, secret hosts in S4).
 *
 * Only hashes are kept, in memory: a bearer never outlives this boot, so a
 * restart or restore ends every launch (like approvals, §2.5). A bearer is
 * valid only with its own machine's token (the router checks both), and ends
 * when its launch ends, its machine disconnects or stops, its project's keys
 * are revoked, or the host locks.
 *
 * S3's broker calls {@link LaunchBearers.resolve} after the router has
 * authenticated the machine; it never sees the token.
 */

const hash = (token: string) => createHash('sha256').update(token).digest();

/**
 * What a connected account's placeholder starts with (§28.4), so one that has
 * ended is told apart from a token of the project's own. The Supabase CLI
 * takes only `sbp_` and 40 hex; Vercel's only word characters.
 */
const CONNECTION_PREFIX: Record<OptionalServiceId, string> = { vercel: `${PLACEHOLDER_PREFIX}c0`, supabase: 'sbp_c10dc10d' };
export const looksLikeConnectionPlaceholder = (value: string): boolean => Object.values(CONNECTION_PREFIX).some((p) => value.startsWith(p));
/** One anywhere in a header value, after any scheme. */
export const carriesConnectionPlaceholder = (header: string): boolean => header.split(/\s+/).some(looksLikeConnectionPlaceholder);

export class LaunchBearers {
  private readonly byHash = new Map<string, LaunchBinding>();
  private readonly placeholders = new Map<string, LaunchBinding>();
  private readonly connections = new Map<string, { binding: LaunchBinding; service: OptionalServiceId }>();
  private readonly listeners = new Set<(ended: LaunchBinding[], reason: string) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: Omit<LaunchBinding, 'launchId' | 'issuedAt'>): { bearer: string; binding: LaunchBinding } {
    const bearer = `${BEARER_PREFIX}${toB64url(randomBytes(32))}`;
    const full: LaunchBinding = { ...binding, launchId: `ln_${toB64url(randomBytes(12))}`, issuedAt: this.now() };
    this.byHash.set(hash(bearer).toString('base64url'), full);
    return { bearer, binding: full };
  }

  /** The binding for a bearer presented on `machineId`'s connection, or null (unknown, ended, or another machine's). */
  resolve(bearer: string, machineId: string): LaunchBinding | null {
    if (typeof bearer !== 'string' || !bearer.startsWith(BEARER_PREFIX) || bearer.length > 200) return null;
    const binding = this.byHash.get(hash(bearer).toString('base64url'));
    return binding && binding.machineId === machineId ? binding : null;
  }

  /**
   * S4: the value this launch gets as `GH_TOKEN`. Unlike the bearer the agent
   * holds it, so it is good for nothing but the host's GitHub proxy, from this
   * machine, while the launch lives.
   */
  issuePlaceholder(launchId: string): string | null {
    const binding = this.active().find((b) => b.launchId === launchId);
    if (!binding) return null;
    const value = `${PLACEHOLDER_PREFIX}${toB64url(randomBytes(24))}`;
    this.placeholders.set(hash(value).toString('base64url'), binding);
    return value;
  }

  resolvePlaceholder(value: string, machineId: string): LaunchBinding | null {
    if (!value.startsWith(PLACEHOLDER_PREFIX) || value.length > 200) return null;
    const binding = this.placeholders.get(hash(value).toString('base64url'));
    return binding && binding.machineId === machineId ? binding : null;
  }

  /**
   * A connected account's token stand-in for this launch: good for nothing but
   * the host's route to that vendor, from this machine, while the launch lives.
   */
  issueConnection(launchId: string, service: OptionalServiceId): string | null {
    const binding = this.active().find((b) => b.launchId === launchId);
    if (!binding) return null;
    const random = service === 'supabase' ? randomBytes(16).toString('hex') : randomBytes(24).toString('hex');
    const value = `${CONNECTION_PREFIX[service]}${random}`;
    this.connections.set(hash(value).toString('base64url'), { binding, service });
    return value;
  }

  resolveConnection(value: string, machineId: string): { binding: LaunchBinding; service: OptionalServiceId } | null {
    if (value.length > 200 || !looksLikeConnectionPlaceholder(value)) return null;
    const found = this.connections.get(hash(value).toString('base64url'));
    return found && found.binding.machineId === machineId ? found : null;
  }

  /** Called with every binding that ends, so S3 can abort live streams (§6.3: revoke reaches running machines). */
  onEnd(listener: (ended: LaunchBinding[], reason: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  endWhere(match: (b: LaunchBinding) => boolean, reason: string): LaunchBinding[] {
    const ended: LaunchBinding[] = [];
    for (const [key, b] of this.byHash) {
      if (match(b)) {
        this.byHash.delete(key);
        ended.push(b);
      }
    }
    for (const [key, b] of this.placeholders) if (ended.includes(b)) this.placeholders.delete(key);
    for (const [key, c] of this.connections) if (ended.includes(c.binding)) this.connections.delete(key);
    if (ended.length > 0) for (const l of this.listeners) l(ended, reason);
    return ended;
  }

  endLaunch(launchId: string, reason = 'launch ended'): LaunchBinding[] {
    return this.endWhere((b) => b.launchId === launchId, reason);
  }

  endMachine(machineId: string, reason = 'machine disconnected'): LaunchBinding[] {
    return this.endWhere((b) => b.machineId === machineId, reason);
  }

  endProject(project: string, reason = 'project keys revoked'): LaunchBinding[] {
    return this.endWhere((b) => b.project === project, reason);
  }

  endAll(reason: string): LaunchBinding[] {
    return this.endWhere(() => true, reason);
  }

  active(): LaunchBinding[] {
    return [...this.byHash.values()];
  }
}

/** A new machine token and the hash the host keeps (the token itself goes only into the Machines API `files`). */
export function newMachineToken(): { token: string; tokenHash: string } {
  const token = `${MACHINE_TOKEN_PREFIX}${toB64url(randomBytes(32))}`;
  return { token, tokenHash: machineTokenHash(token) };
}

export function machineTokenHash(token: string): string {
  return hash(token).toString('base64url');
}

export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const leaseBytes = (lease: Lease) => utf8(canonicalJson({ machineId: lease.machineId, until: lease.until, boot: lease.boot }));

export function signLease(identitySecretKey: string, lease: Lease): SignedLease {
  return { ...lease, sig: signWith(identitySecretKey, SIGN_DOMAIN.lease, leaseBytes(lease)) };
}

/** The root watchdog's check: signed by the pinned host key, for this machine. */
export function verifyLease(raw: unknown, hostKey: string, machineId: string): SignedLease | null {
  if (!raw || typeof raw !== 'object') return null;
  const l = raw as SignedLease;
  if (l.machineId !== machineId || typeof l.until !== 'number' || !Number.isSafeInteger(l.until) || typeof l.boot !== 'string' || typeof l.sig !== 'string') return null;
  return verifySignature(hostKey, SIGN_DOMAIN.lease, leaseBytes(l), l.sig) ? { machineId: l.machineId, until: l.until, boot: l.boot, sig: l.sig } : null;
}
