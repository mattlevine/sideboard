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
import type { ConnectorGrant } from '../connector/store.js';
import type { CloudToolAccess, Receipt as ToolReceipt, TurnStatus, WorkspaceView } from '../connector/tools.js';
import type { CloudHost } from './cloud-host.js';
import { deniedResponse, featureAllowed } from './host-admission.js';
import { openCards, raiseCard, resolveCard, type CardSpec } from './host-journal-ops.js';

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
};

type AskOrigin = { askId: string; grantId: string; kind: 'merge' | 'archive'; workspaceId: string; createdAt: number };

export type CloudConnectorOptions = {
  fetchImpl?: typeof fetch;
  /** The relay's `/health` features (default: fetched from the relay this host uses). */
  relayFeatures?: () => Promise<string[]>;
  /** How often `wait_for_turn` looks at the rows. */
  waitPollMs?: number;
  version?: string;
};

const ID_SAFE = /^[A-Za-z0-9._:-]{1,128}$/;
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
  /** Turn ids seen when this connector last sent to a chat: a wait right after a send waits for the next turn. */
  private readonly sentAt = new Map<string, string | null>();
  /** Told when the child should change (on/off, lock); S3b-c's launcher listens. */
  onChange: (() => void) | null = null;

  constructor(
    private readonly host: CloudHost,
    private readonly opts: CloudConnectorOptions = {},
  ) {
    this.auth = new CloudConnectorAuth({
      dir: host.store.dir,
      now: host.now,
      fetchImpl: opts.fetchImpl,
      revoked: (id) => host.state.revokedConnectors.includes(id),
    });
    this.asksPath = join(host.store.dir, 'connector-asks.json');
    this.handle = createConnectorHttp({
      auth: this.auth,
      origin: () => this.origin,
      denied: () => this.denied(),
      consentProjects: () => this.consentProjects(),
      onConsent: (p) => this.raiseConsent(p),
      access: (grant) => this.access(grant),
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
    for (const m of this.host.machines.all()) if (m.project) out.set(projectRef(m.project), m.project);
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
  async change(change: AssistantsChange, by: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.host.locked) return { ok: false, reason: 'locked' };
    const next = { ...this.auth.settings };
    if (change.on === true && !next.on) {
      let relay: string[] = [];
      try {
        relay = await (this.opts.relayFeatures ?? (() => relayCloudFeatures(this.relayOrigin(), this.opts.fetchImpl)))();
      } catch {
        return { ok: false, reason: 'could not read the relay’s features; try again' };
      }
      const allowed = featureAllowed('connector', { logKinds: this.host.features?.logKinds ?? [] }, relay);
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
    // A merge needs a GitHub credential the cloud host does not hold before S4's GitHub App.
    // The approval is recorded for exactly this head; nothing runs it yet.
    this.host.audit('merge-approved', { askId: card.askId, workspace: origin.workspaceId, principal, by: signer, headSha: String(card.fields.headSha ?? ''), pr: Number(card.fields.pr ?? 0) });
    this.host.audit('merge-not-run', { askId: card.askId, reason: 'no GitHub credential on the cloud host before S4' });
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

  /** Lock: every grant revoked and every call ended; the child stops (S3b-c). */
  lock(): { grantsRevoked: number; tunnelClosed: boolean } {
    const grantsRevoked = this.auth.revokeAll('lock');
    this.abortAll();
    this.setOrigin(null);
    this.onChange?.();
    return { grantsRevoked, tunnelClosed: true };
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

  private views(): WorkspaceView[] {
    const rows = new Map((this.host.workspace?.rows() ?? []).map((r) => [r.workspaceId, r]));
    const cards = Object.values(openCards(this.host));
    const asks = this.asks();
    return this.host.machines.all().map((m) => {
      const row = rows.get(m.workspaceId);
      const chats = Object.values(row?.chats ?? {});
      const open = Object.values(row?.asks ?? {}).filter((a) => !a.resolvedBy);
      const hostCards = asks.filter((a) => a.workspaceId === m.workspaceId && cards.some((c) => c.askId === a.askId)).length;
      const lifecycle = row?.lifecycle ?? (m.state === 'archived' ? 'archived' : 'live');
      const status: WorkspaceView['status'] =
        lifecycle !== 'live'
          ? lifecycle
          : m.state === 'failed' || m.state === 'quarantined'
            ? 'failed'
            : m.state === 'creating' || m.state === 'starting'
              ? 'starting'
              : open.length > 0
                ? 'needs-you'
                : chats.some((c) => c.turn?.state === 'running' || c.turn?.state === 'stopping')
                  ? 'running'
                  : 'idle';
      return {
        id: m.workspaceId,
        project: projectRef(m.project),
        // The title the workspace was created with; the row's title can come from a chat's first message.
        title: m.title || row?.title || '',
        branch: m.branch,
        repo: m.repo,
        status,
        machine: m.state,
        needsYou: open.length + hostCards,
        updatedAt: row?.updatedAt ?? m.createdAt,
        chats: chats.map((c) => ({ chatId: c.chatId, turnId: c.turn?.turnId ?? null, state: (c.turn?.state as WorkspaceView['chats'][number]['state']) ?? null, owner: c.owner })),
        asks: open.map((a) => ({ askId: a.askId, chatId: a.chatId, createdAt: a.at })),
        machineId: m.machineId || null,
        volumeId: m.volumeId,
      };
    });
  }

  private access(grant: ConnectorGrant): CloudToolAccess {
    const projects = new Set(grant.projects);
    const principal = `connector:${grant.id}`;
    const mine = () => this.views().filter((w) => projects.has(w.project));
    const forward = async (ws: WorkspaceView, kind: string, payload: Record<string, unknown>): Promise<ToolReceipt> => {
      const hooks = this.host.workspaceHooks;
      const opId = newOpId();
      if (!hooks) return { opId, outcome: 'refused' };
      const target = `workspace:${ws.id}`;
      const op = { opId, kind, target, principal, payload, fp: opFingerprint({ kind, target, principal, payload }), createdAt: this.host.now() };
      const r = await hooks.forward(ws.id, op, true);
      const state = String(r.state ?? 'unknown');
      const queued = (r.outcome as { queued?: unknown } | undefined)?.queued === true;
      return { opId, outcome: state === 'applied' ? (queued ? 'queued' : 'applied') : state === 'refused' ? 'refused' : 'unknown' };
    };
    const access: CloudToolAccess = {
      projects: () => {
        const known = this.knownProjects();
        return grant.projects.map((id) => ({ id, name: projectName(known.get(id) ?? id) }));
      },
      workspaces: () => mine(),
      workspace: (id) => mine().find((w) => w.id === id) ?? null,
      hostAsks: () => {
        const open = openCards(this.host);
        return this.asks()
          .filter((a) => a.grantId === grant.id && open[a.askId])
          .map((a) => ({ askId: a.askId, workspaceId: a.workspaceId, kind: a.kind, createdAt: a.createdAt }));
      },
      wait: (ws, chatId, timeoutMs, signal) => this.waitTurn(ws.id, chatId, timeoutMs, signal, mine),
      create: async (spec, signal) => {
        const path = this.knownProjects().get(spec.project);
        const hooks = this.host.workspaceHooks;
        if (!path || !hooks) return { error: 'create_refused' };
        // The grant's daily cap, before anything reaches the pool (and so the Machines API).
        if (!this.auth.takeCreate(grant.id, this.auth.settings.dailyCreates)) {
          this.host.audit('connector-create-capped', { grant: grant.id, principal });
          return { error: 'create_cap' };
        }
        if (signal.aborted) return { error: 'revoked' };
        const opId = newOpId();
        const payload = { project: path, repo: spec.repo, branch: spec.branch, title: spec.title, harness: spec.harness };
        const r = await hooks.hostOp('create', { opId, fp: opFingerprint({ kind: 'create', target: 'host', principal, payload }), payload, principal }, { at: this.host.now() });
        if (!r || r.state === 'refused') return { error: 'create_refused' };
        if (r.state === 'unknown') return { error: 'create_unknown' };
        const id = String(r.outcome.workspaceId ?? '');
        this.host.audit('connector-created', { grant: grant.id, principal, workspace: id, opId });
        return { id, status: 'starting' };
      },
      send: async (ws, chatId, text, signal) => {
        const before = ws.chats.find((c) => c.chatId === chatId);
        this.sentAt.set(`${ws.id}/${chatId}`, before?.turnId ?? null);
        // Verbatim: no git-button phrase is expanded and nothing is granted by the text (§17.2, T11b).
        const receipt = await forward(ws, 'send', { chatId, text });
        if (receipt.outcome === 'refused') this.sentAt.delete(`${ws.id}/${chatId}`);
        // A chat this assistant started is owned by its grant (§17.3); a compare-and-set from no owner.
        if (!before && receipt.outcome !== 'refused' && !signal.aborted) {
          await forward(ws, 'adopt', { chatId, expectedOwner: null, owner: principal }).catch(() => undefined);
        }
        return receipt;
      },
      stop: async (ws, chatId) => {
        const chat = ws.chats.find((c) => c.chatId === chatId);
        if (!chat?.turnId || (chat.state !== 'running' && chat.state !== 'stopping')) return { opId: newOpId(), outcome: 'applied' };
        return forward(ws, 'stop', { chatId, turnId: chat.turnId });
      },
      askMerge: (ws, target) => {
        if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(ws.repo)) return { error: 'invalid' };
        const askId = `merge-${randomBytes(9).toString('base64url')}`;
        this.saveAsks([...this.asks(), { askId, grantId: grant.id, kind: 'merge', workspaceId: ws.id, createdAt: this.host.now() }]);
        raiseCard(this.host, {
          askId,
          kind: 'merge',
          fields: { repo: ws.repo, pr: target.pr, base: target.base, headSha: target.headSha, method: target.method, workspace: ws.id },
          display: { title: `Merge PR #${target.pr}?`, detail: `${ws.repo} into ${target.base} at ${target.headSha.slice(0, 12)} (${target.method}). Asked by an assistant (${grant.clientName.slice(0, 60)}).` },
        });
        this.host.audit('connector-ask', { grant: grant.id, principal, kind: 'merge', askId, workspace: ws.id });
        return { askId };
      },
      askArchive: (ws) => {
        if (!ws.machineId || !ws.volumeId || !ID_SAFE.test(ws.machineId) || !ID_SAFE.test(ws.volumeId)) return { error: 'invalid' };
        const askId = `archive-${randomBytes(9).toString('base64url')}`;
        this.saveAsks([...this.asks(), { askId, grantId: grant.id, kind: 'archive', workspaceId: ws.id, createdAt: this.host.now() }]);
        raiseCard(this.host, {
          askId,
          kind: 'archive',
          fields: { workspaceId: ws.id, machineId: ws.machineId, volumeId: ws.volumeId },
          display: { title: 'Archive a cloud workspace?', detail: `Its machine and volume are deleted after a device keeps the chat record. Asked by an assistant (${grant.clientName.slice(0, 60)}).` },
        });
        this.host.audit('connector-ask', { grant: grant.id, principal, kind: 'archive', askId, workspace: ws.id });
        return { askId };
      },
    };
    return access;
  }

  /**
   * `wait_for_turn`, status only (§17.2): until the chat's turn ends, a
   * question opens, the time runs out, or the grant is revoked.
   */
  private async waitTurn(workspaceId: string, chatId: string, timeoutMs: number, signal: AbortSignal, mine: () => WorkspaceView[]): Promise<TurnStatus> {
    const deadline = this.host.now() + timeoutMs;
    const key = `${workspaceId}/${chatId}`;
    for (;;) {
      const ws = mine().find((w) => w.id === workspaceId);
      const chat = ws?.chats.find((c) => c.chatId === chatId);
      const asked = Boolean(ws?.asks.some((a) => a.chatId === chatId));
      const running = chat?.state === 'running' || chat?.state === 'stopping';
      // Right after a send, the turn it starts may not be in the rows yet: wait for a turn other than the one seen then.
      const pending = this.sentAt.has(key) && (chat?.turnId ?? null) === this.sentAt.get(key) && !running;
      if (!pending && this.sentAt.has(key)) this.sentAt.delete(key);
      const ended = chat?.turnId && !running && !pending;
      if (asked || ended || signal.aborted || this.host.now() >= deadline || !ws) {
        const outcome = asked ? 'asked' : ended ? (chat!.state === 'done' ? 'completed' : chat!.state === 'failed' ? 'failed' : 'canceled') : null;
        return {
          chatId,
          turnId: chat?.turnId ?? null,
          stillRunning: Boolean(running || pending),
          outcome,
          failureClass: outcome === 'failed' ? 'harness-exit' : null,
          endedAt: ended ? (ws?.updatedAt ?? null) : null,
          needsYou: (ws?.needsYou ?? 0) > 0,
        };
      }
      await new Promise((r) => setTimeout(r, this.opts.waitPollMs ?? 200));
    }
  }
}

export { CONSENT_TTL_MS, GRANTABLE_SCOPES };
