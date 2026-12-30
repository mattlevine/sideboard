import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { opFingerprint } from '../op-envelope.js';
import type { ApprovalPayload } from '../approvals.js';
import { relayCloudFeatures } from '../../relay/cloud-http.js';
import { CloudConnectorAuth, CONSENT_TTL_MS, type PendingConsent } from '../connector/auth.js';
import { createConnectorHttp } from '../connector/http.js';
import type { ConnectorRequest, ConnectorResponse } from '../connector/ipc.js';
import { GRANTABLE_SCOPES, projectName, projectRef } from '../connector/policy.js';
import type { CloudHost } from './cloud-host.js';
import { deniedResponse, featureAllowed } from './host-admission.js';
import { raiseCard, resolveCard, type CardSpec } from './host-journal-ops.js';
import { ConnectorAccess, type AskOrigin } from './connector-access.js';
import { isProjectId } from './project-ids.js';
import { hasNoCheckout } from '../workspace/wire.js';

/**
 * The cloud host's assistant connector, trusted half (docs/system/self-hosted-cloud.md
 * §17). The connector child (S3b-c) forwards every request to {@link CloudConnector.handle};
 * everything that decides lives here:
 *
 * - **Consent** is a `connector-consent` card on every device. Only a device's
 *   verified answer (host-op-ops.ts `answerCard`) reaches {@link cardAnswered};
 *   no tool and no forwarded request can answer one (T11f).
 * - **Revocation** reads the merged log: a `revoke-connector` entry is applied
 *   in `applyEffects` (fsynced before the log-ack is signed), and every bearer
 *   check, code exchange and refresh asks the log again (§17.5).
 * - **Projects** limit every list, read, wait and write; another project's
 *   workspace is "not found" (§17.2).
 * - **Writes** carry an `opId` and the principal `connector:<grant>`; merges
 *   and archives only raise a card for the person (§17.4).
 */

export type AssistantsChange = { on?: boolean; projects?: string[]; dailyCreates?: number };

export type AssistantsView = {
  on: boolean;
  /** Projects consent proposes (all known projects when the person chose none). */
  projects: { id: string; name: string; chosen: boolean }[];
  dailyCreates: number;
  grants: {
    id: string;
    clientName: string;
    verified: boolean;
    redirectHost: string;
    scopes: string[];
    projects: string[];
    createdAt: number;
    lastUsedAt: number | null;
    revokedAt: number | null;
  }[];
  /** The public address, once the edge gave one (S3b-c). */
  url: string | null;
  /** S3b-c: where the connector child is (starting, getting a certificate, serving, error) and why it is not serving. */
  runner: { state: 'off' | 'starting' | 'certificate' | 'serving' | 'error'; error: string | null; tunnel: string | null } | null;
};


export type CloudConnectorOptions = {
  fetchImpl?: typeof fetch;
  /** The relay's `/health` features (default: fetched from the relay this host uses). */
  relayFeatures?: () => Promise<string[]>;
  /** How often `wait_for_turn` looks at the rows. */
  waitPollMs?: number;
  version?: string;
};

const newOpId = () => randomBytes(16).toString('base64url');

function writeAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  const fd = openSync(tmp, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export class CloudConnector {
  readonly auth: CloudConnectorAuth;
  readonly handle: (req: ConnectorRequest) => Promise<ConnectorResponse>;
  private origin: string | null = null;
  private readonly trackers = new Map<string, Set<AbortController>>();
  private readonly asksPath: string;
  private sweeper: NodeJS.Timeout | null = null;
  private readonly tools: ConnectorAccess;
  /** Told when the child should change (on/off, lock); S3b-c's launcher listens. */
  onChange: (() => void) | null = null;
  /** Set by the runner (connector-launch.ts): its state for Settings → Cloud → Assistants. */
  runnerStatus: (() => AssistantsView['runner']) | null = null;
  /** Set by the runner (connector-launch.ts): stop the child and wait at most `ms` for it to exit. */
  closeTunnel: ((ms: number) => Promise<boolean>) | null = null;
  /** Why the child cannot run on this host (no isolated launcher), or null. Turning Assistants on is refused with it. */
  launchBlocked: string | null = null;

  constructor(
    private readonly host: CloudHost,
    private readonly opts: CloudConnectorOptions = {},
  ) {
    this.auth = new CloudConnectorAuth({
      dir: host.store.dir,
      now: host.now,
      fetchImpl: opts.fetchImpl,
      revoked: (id) => host.state.revokedConnectors.includes(id),
      // Every expiry path (the sweep, a browser poll, a new /authorize) resolves the card at once.
      onExpired: (p) => resolveCard(host, p.authRequestId, 'expired'),
    });
    this.asksPath = join(host.store.dir, 'connector-asks.json');
    this.tools = new ConnectorAccess(host, { auth: this.auth, knownProjects: () => this.knownProjects(), asks: () => this.asks(), saveAsks: (a) => this.saveAsks(a), ...(opts.waitPollMs !== undefined ? { waitPollMs: opts.waitPollMs } : {}) });
    this.handle = createConnectorHttp({
      auth: this.auth,
      origin: () => this.origin,
      denied: () => this.denied(),
      consentProjects: () => this.consentProjects(),
      onConsent: (p) => this.raiseConsent(p),
      access: (grant) => this.tools.access(grant),
      track: (grantId) => this.track(grantId),
      audit: (event, data) => host.audit(event, data),
      version: opts.version ?? 'cloud',
    });
    this.sweeper = setInterval(() => this.sweep(), 15_000);
    this.sweeper.unref?.();
  }

  close(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    this.abortAll();
  }

  /** The public origin requests must name (`https://m-….<zone>`), from the edge session. */
  setOrigin(origin: string | null): void {
    this.origin = origin ? origin.replace(/\/+$/, '') : null;
  }

  get url(): string | null {
    return this.origin ? `${this.origin}/mcp` : null;
  }

  get on(): boolean {
    return this.auth.settings.on && !this.host.locked;
  }

  // ── Admission ───────────────────────────────────────────────────────────────

  /** R4 first: off, locked, booting, hold, draining or stopped answers 503, and nothing else runs. */
  private denied(): ConnectorResponse | null {
    if (!this.on) return { status: 503, headers: { 'content-type': 'text/plain', 'retry-after': '3600' }, body: 'Assistants are off on this cloud host.' };
    const decision = this.host.admission('connector');
    if (decision.allow) return null;
    const r = deniedResponse(decision, this.host.hostState);
    return { status: r.status, headers: { 'retry-after': r.headers['Retry-After']!, 'content-type': 'text/plain' }, body: r.body };
  }

  // ── Settings → Cloud → Assistants ───────────────────────────────────────────

  /** Every project this host knows: its workspaces' and its pushed items' (by ref). */
  knownProjects(): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of this.host.machines.all()) if (m.project && !hasNoCheckout(m.kind) && !isProjectId(m.project)) out.set(projectRef(m.project), m.project); // an id has no name to show
    if (!this.host.locked) for (const item of this.host.store.vault().items) if (item.project) out.set(projectRef(item.project), item.project);
    return out;
  }

  private consentProjects(): string[] {
    const known = [...this.knownProjects().keys()];
    const chosen = this.auth.settings.projects;
    return (chosen.length ? chosen.filter((p) => known.includes(p)) : known).sort();
  }

  /**
   * Turn Assistants on or off, or change what a consent proposes. On needs R3's
   * enforcement rule: this host enforces `revoke-connector` and its relay
   * preserves unknown log kinds (`log-kinds-open`); otherwise it is refused with why.
   */
  /** R3's enforcement rule, checked now: this host enforces `revoke-connector`, and its relay preserves new log kinds. */
  async featureCheck(): Promise<{ ok: true } | { ok: false; why: string }> {
    let relay: string[] = [];
    try {
      relay = await (this.opts.relayFeatures ?? (() => relayCloudFeatures(this.relayOrigin(), this.opts.fetchImpl)))();
    } catch {
      return { ok: false, why: 'could not read the relay’s features; try again' };
    }
    return featureAllowed('connector', { logKinds: this.host.features?.logKinds ?? [] }, relay);
  }

  async change(change: AssistantsChange, by: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.host.locked) return { ok: false, reason: 'locked' };
    const next = { ...this.auth.settings };
    if (change.on === true && !next.on) {
      if (this.launchBlocked) return { ok: false, reason: this.launchBlocked };
      const allowed = await this.featureCheck();
      if (!allowed.ok) {
        this.host.audit('assistants-refused', { by, reason: allowed.why });
        return { ok: false, reason: allowed.why };
      }
    }
    if (change.on !== undefined) next.on = change.on;
    if (change.projects !== undefined) {
      if (!change.projects.every((p) => /^p-[A-Za-z0-9_-]{20}$/.test(p))) return { ok: false, reason: 'invalid project' };
      next.projects = [...new Set(change.projects)].sort();
    }
    if (change.dailyCreates !== undefined) {
      if (!Number.isSafeInteger(change.dailyCreates) || change.dailyCreates < 1 || change.dailyCreates > 100) return { ok: false, reason: 'invalid daily limit' };
      next.dailyCreates = change.dailyCreates;
    }
    next.changedBy = by;
    next.changedAt = this.host.now();
    this.auth.setSettings(next);
    this.host.audit('assistants', { by, on: next.on, projects: next.projects, dailyCreates: next.dailyCreates });
    // Off ends what is in flight now; the child stops too (S3b-c).
    if (!next.on) this.abortAll();
    this.onChange?.();
    return { ok: true };
  }

  private relayOrigin(): string {
    const u = new URL(this.host.opts.relayUrl);
    return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
  }

  view(): AssistantsView {
    const known = this.knownProjects();
    const chosen = new Set(this.auth.settings.projects);
    return {
      on: this.auth.settings.on,
      projects: [...known.entries()].map(([id, path]) => ({ id, name: projectName(path), chosen: chosen.size === 0 || chosen.has(id) })).sort((a, b) => a.name.localeCompare(b.name)),
      dailyCreates: this.auth.settings.dailyCreates,
      grants: this.auth.listGrants().map((g) => ({
        id: g.id,
        clientName: g.clientName,
        verified: g.verified,
        redirectHost: g.redirectHost,
        scopes: g.scopes,
        projects: g.projects,
        createdAt: g.createdAt,
        lastUsedAt: g.lastUsedAt ?? null,
        revokedAt: g.revokedAt ?? (this.host.state.revokedConnectors.includes(g.id) ? this.host.now() : null),
      })),
      url: this.url,
      runner: this.runnerStatus?.() ?? (this.launchBlocked ? { state: 'error', error: this.launchBlocked, tunnel: null } : null),
    };
  }

  // ── Consent and the person's answers ────────────────────────────────────────

  private raiseConsent(p: PendingConsent): void {
    const names = this.knownProjects();
    const card: CardSpec = {
      askId: p.authRequestId,
      kind: 'connector-consent',
      fields: {
        authRequestId: p.authRequestId,
        clientId: p.clientId,
        redirectUri: p.redirectUri,
        codeChallenge: p.codeChallenge,
        resource: p.resource,
        scopes: p.scopes,
        projects: p.projects,
        shortCode: p.shortCode,
      },
      display: {
        title: 'Allow an assistant to use your cloud?',
        detail: `${p.verified ? 'Verified' : 'Self-registered'} app calling itself “${p.clientName}”, returning to ${p.redirectHost}.`,
        consent: {
          // The person matches the browser's code among three; the order does not give it away.
          codes: [p.shortCode, ...p.decoys].sort(),
          redirectHost: p.redirectHost,
          verification: p.verified ? 'cimd' : 'dcr',
          clientName: p.clientName,
          scopes: p.scopes,
          projectNames: p.projects.map((id) => projectName(names.get(id) ?? id)),
        },
      },
    };
    raiseCard(this.host, card);
    this.host.audit('connector-consent-asked', { authRequestId: p.authRequestId, client: p.clientName.slice(0, 80), verified: p.verified, redirectHost: p.redirectHost, scopes: p.scopes, projects: p.projects });
  }

  /**
   * Before `answerCard` commits a verified answer (security review of #624): a
   * reason to refuse, or null. Only for cards this connector raised.
   * - Consent whose request expired is refused, so no device is told "Allowed" with no grant.
   * - Consent, merge and archive are the phone's to sign (§17.4): the owner Mac's signature is
   *   refused. Today every enrolled client other than the owner was added as a phone
   *   (`enrollPhone`); if Macs are ever added as clients, `add-client` needs a device kind.
   */
  precommit(card: CardSpec, signer: string): string | null {
    const mine = card.kind === 'connector-consent' ? card.askId.startsWith('ar_') : (card.kind === 'merge' || card.kind === 'archive') && this.asks().some((a) => a.askId === card.askId);
    if (!mine) return null;
    if (signer === this.host.state.owner) return 'answer on your phone: assistant consent, merges and archives are approved there';
    if (card.kind === 'connector-consent' && this.auth.consent(card.askId)?.status !== 'pending') {
      resolveCard(this.host, card.askId, 'expired');
      return 'expired';
    }
    return null;
  }

  /** After `answerCard` committed a verified device answer for a card the connector raised. */
  cardAnswered(card: CardSpec, payload: ApprovalPayload, signer: string): void {
    if (card.kind === 'connector-consent') {
      const id = String(card.fields.authRequestId ?? '');
      const grant = this.auth.decide(id, payload.decision, signer);
      if (grant) this.host.audit('connector-granted', { grant: grant.id, client: grant.clientName.slice(0, 80), verified: grant.verified, scopes: grant.scopes, projects: grant.projects, by: signer });
      else this.host.audit(payload.decision === 'deny' ? 'connector-denied' : 'connector-consent-lapsed', { authRequestId: id, by: signer });
      return;
    }
    const origin = this.asks().find((a) => a.askId === card.askId);
    if (!origin) return;
    this.saveAsks(this.asks().filter((a) => a.askId !== card.askId));
    const principal = `connector:${origin.grantId}`;
    if (payload.decision === 'deny') {
      this.host.audit(`${origin.kind}-denied`, { askId: card.askId, workspace: origin.workspaceId, principal, by: signer });
      return;
    }
    // The person approved, but a grant revoked meanwhile starts nothing (§17.5).
    if (!this.auth.live(origin.grantId)) {
      this.host.audit(`${origin.kind}-not-run`, { askId: card.askId, workspace: origin.workspaceId, principal, reason: 'grant revoked' });
      return;
    }
    if (origin.kind === 'archive') {
      const hooks = this.host.workspaceHooks;
      const opId = newOpId();
      this.host.audit('archive-approved', { askId: card.askId, workspace: origin.workspaceId, principal, by: signer, opId });
      void hooks
        ?.hostOp('archive-workspace', { opId, fp: opFingerprint({ kind: 'archive-workspace', target: 'host', principal, payload: { workspaceId: origin.workspaceId } }), payload: { workspaceId: origin.workspaceId }, principal }, { at: this.host.now() })
        .then((r) => this.host.audit('archive-requested', { workspace: origin.workspaceId, principal, opId, state: r?.state ?? 'refused' }));
      return;
    }
    // S4's GitHub proxy merges only what a workspace asks to merge. An assistant's card is not
    // such an ask: the approval is recorded for exactly this head, and nothing runs it.
    this.host.audit('merge-approved', { askId: card.askId, workspace: origin.workspaceId, principal, by: signer, headSha: String(card.fields.headSha ?? ''), pr: Number(card.fields.pr ?? 0) });
    this.host.audit('merge-not-run', { askId: card.askId, reason: 'an assistant’s merge is not run from the cloud' });
  }

  private asks(): AskOrigin[] {
    if (!existsSync(this.asksPath)) return [];
    try {
      return JSON.parse(readFileSync(this.asksPath, 'utf8')) as AskOrigin[];
    } catch {
      return [];
    }
  }

  private saveAsks(asks: AskOrigin[]): void {
    writeAtomic(this.asksPath, JSON.stringify(asks.slice(-500)));
  }

  // ── Revocation, Lock, expiry ────────────────────────────────────────────────

  /**
   * The merged log changed (host-effects.ts `applyEffects`, also at boot in
   * hold): every `revoke-connector` is marked revoked in the store and fsynced
   * before this returns, so the log-ack that follows covers it. In-flight calls
   * of a revoked grant answer 401 at once.
   */
  applyLog(): void {
    for (const id of this.host.state.revokedConnectors) {
      const g = this.auth.grant(id);
      if (!g) continue;
      if (this.auth.revokeGrant(id, 'revoke-connector')) this.host.audit('connector-revoked', { grant: id, client: g.clientName.slice(0, 80) });
      this.abort(id);
    }
  }

  /**
   * Lock: every grant revoked and every call ended, then the child stops. `tunnel` says true only
   * once the child has exited (its tunnel died with it), within a bounded wait; otherwise false.
   * With no child ever started there is no tunnel: true.
   */
  lock(waitMs = 2000): { grantsRevoked: number; tunnel: Promise<boolean> } {
    const grantsRevoked = this.auth.revokeAll('lock');
    this.abortAll();
    this.setOrigin(null);
    this.onChange?.();
    return { grantsRevoked, tunnel: this.closeTunnel ? this.closeTunnel(waitMs).catch(() => false) : Promise.resolve(true) };
  }

  private sweep(): void {
    for (const p of this.auth.expire()) resolveCard(this.host, p.authRequestId, 'expired');
  }

  /** Expire now (tests; the timer does this every 15 s). */
  sweepNow(): void {
    this.sweep();
  }

  private track(grantId: string): { signal: AbortSignal; release(): void } {
    const ctl = new AbortController();
    const set = this.trackers.get(grantId) ?? new Set();
    set.add(ctl);
    this.trackers.set(grantId, set);
    if (!this.auth.live(grantId)) ctl.abort();
    return { signal: ctl.signal, release: () => set.delete(ctl) };
  }

  private abort(grantId: string): void {
    for (const ctl of this.trackers.get(grantId) ?? []) ctl.abort();
    this.trackers.delete(grantId);
  }

  private abortAll(): void {
    for (const id of [...this.trackers.keys()]) this.abort(id);
  }

  // ── The tools' view of the host ─────────────────────────────────────────────

}

export { CONSENT_TTL_MS, GRANTABLE_SCOPES };
