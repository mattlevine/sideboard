import { randomBytes } from 'node:crypto';
import { opFingerprint } from '../op-envelope.js';
import type { CloudConnectorAuth } from '../connector/auth.js';
import { projectName, projectRef } from '../connector/policy.js';
import type { ConnectorGrant } from '../connector/store.js';
import type { CloudToolAccess, Receipt as ToolReceipt, TurnStatus, WorkspaceView } from '../connector/tools.js';
import type { CloudHost } from './cloud-host.js';
import { openCards, raiseCard } from './host-journal-ops.js';

/**
 * The cloud tools' view of the host, for one grant (docs/system/self-hosted-cloud.md
 * §17.2): typed workspace views (ids, enums, counts, a title and a branch), the
 * grant's projects only, and the writes as the host's own operations with the
 * principal `connector:<grant>`. Used by connector.ts.
 */

export type AskOrigin = { askId: string; grantId: string; kind: 'merge' | 'archive'; workspaceId: string; createdAt: number };

export type ConnectorAccessContext = {
  auth: CloudConnectorAuth;
  knownProjects(): Map<string, string>;
  asks(): AskOrigin[];
  saveAsks(asks: AskOrigin[]): void;
  waitPollMs?: number;
};

const ID_SAFE = /^[A-Za-z0-9._:-]{1,128}$/;
const newOpId = () => randomBytes(16).toString('base64url');

export class ConnectorAccess {
  /** Turn ids seen when this connector last sent to a chat: a wait right after a send waits for the next turn. */
  private readonly sentAt = new Map<string, string | null>();

  constructor(
    private readonly host: CloudHost,
    private readonly ctx: ConnectorAccessContext,
  ) {}

  views(): WorkspaceView[] {
    const rows = new Map((this.host.workspace?.rows() ?? []).map((r) => [r.workspaceId, r]));
    const cards = Object.values(openCards(this.host));
    const asks = this.ctx.asks();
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
        // The workspace's own title (its create, or a title a sender set); never a chat's auto title from message text.
        title: m.title,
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

  access(grant: ConnectorGrant): CloudToolAccess {
    const projects = new Set(grant.projects);
    const principal = `connector:${grant.id}`;
    const mine = () => this.views().filter((w) => projects.has(w.project));
    /** The grant still counts, and its request was not revoked: checked again right before every dispatch (§17.5). */
    const live = (signal: AbortSignal) => !signal.aborted && this.ctx.auth.live(grant.id) !== null;
    const forward = async (ws: WorkspaceView, kind: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<ToolReceipt> => {
      const hooks = this.host.workspaceHooks;
      const opId = newOpId();
      if (!hooks || !live(signal)) return { opId, outcome: 'refused' };
      // A stopped or provisioning machine is woken first, as its own step; a revoke meanwhile dispatches nothing.
      if (this.host.machines.byWorkspace(ws.id)?.state !== 'started') {
        const wakePayload = { workspaceId: ws.id };
        await hooks
          .hostOp('wake', { opId: newOpId(), fp: opFingerprint({ kind: 'wake', target: 'host', principal, payload: wakePayload }), payload: wakePayload, principal }, { at: this.host.now() })
          .catch(() => null);
        if (!live(signal)) {
          this.host.audit('connector-not-dispatched', { grant: grant.id, principal, kind, workspace: ws.id, reason: 'revoked during wake' });
          return { opId, outcome: 'refused' };
        }
      }
      const target = `workspace:${ws.id}`;
      const op = { opId, kind, target, principal, payload, fp: opFingerprint({ kind, target, principal, payload }), createdAt: this.host.now() };
      // Never wake here: a wake that failed or timed out above is not retried inside forward, where no
      // grant check follows it. A workspace that is not up answers owner-offline and nothing is dispatched.
      const r = await hooks.forward(ws.id, op, false);
      const state = String(r.state ?? 'unknown');
      const queued = (r.outcome as { queued?: unknown } | undefined)?.queued === true;
      if (state === 'owner-offline') this.host.audit('connector-not-dispatched', { grant: grant.id, principal, kind, workspace: ws.id, reason: 'workspace not up after its wake' });
      return { opId, outcome: state === 'applied' ? (queued ? 'queued' : 'applied') : state === 'refused' ? 'refused' : state === 'owner-offline' ? 'owner-offline' : 'unknown' };
    };
    const access: CloudToolAccess = {
      projects: () => {
        const known = this.ctx.knownProjects();
        return grant.projects.map((id) => ({ id, name: projectName(known.get(id) ?? id) }));
      },
      workspaces: () => mine(),
      workspace: (id) => mine().find((w) => w.id === id) ?? null,
      hostAsks: () => {
        const open = openCards(this.host);
        return this.ctx.asks()
          .filter((a) => a.grantId === grant.id && open[a.askId])
          .map((a) => ({ askId: a.askId, workspaceId: a.workspaceId, kind: a.kind, createdAt: a.createdAt }));
      },
      wait: (ws, chatId, timeoutMs, signal) => this.waitTurn(ws.id, chatId, timeoutMs, signal, mine),
      create: async (spec, signal) => {
        const path = this.ctx.knownProjects().get(spec.project);
        const hooks = this.host.workspaceHooks;
        if (!path || !hooks) return { error: 'create_refused' };
        // The grant's daily cap, before anything reaches the pool (and so the Machines API).
        if (!this.ctx.auth.takeCreate(grant.id, this.ctx.auth.settings.dailyCreates)) {
          this.host.audit('connector-create-capped', { grant: grant.id, principal });
          return { error: 'create_cap' };
        }
        if (!live(signal)) return { error: 'revoked' };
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
        const receipt = await forward(ws, 'send', { chatId, text }, signal);
        const sent = receipt.outcome !== 'refused' && receipt.outcome !== 'owner-offline';
        if (!sent) this.sentAt.delete(`${ws.id}/${chatId}`);
        // A chat this assistant started is owned by its grant (§17.3); a compare-and-set from no owner.
        if (!before && sent && !signal.aborted) {
          await forward(ws, 'adopt', { chatId, expectedOwner: null, owner: principal }, signal).catch(() => undefined);
        }
        return receipt;
      },
      stop: async (ws, chatId, signal) => {
        const chat = ws.chats.find((c) => c.chatId === chatId);
        if (!chat?.turnId || (chat.state !== 'running' && chat.state !== 'stopping')) return { opId: newOpId(), outcome: 'applied' };
        return forward(ws, 'stop', { chatId, turnId: chat.turnId }, signal);
      },
      askMerge: (ws, target) => {
        if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(ws.repo)) return { error: 'invalid' };
        const askId = `merge-${randomBytes(9).toString('base64url')}`;
        this.ctx.saveAsks([...this.ctx.asks(), { askId, grantId: grant.id, kind: 'merge', workspaceId: ws.id, createdAt: this.host.now() }]);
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
        this.ctx.saveAsks([...this.ctx.asks(), { askId, grantId: grant.id, kind: 'archive', workspaceId: ws.id, createdAt: this.host.now() }]);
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
      await new Promise((r) => setTimeout(r, this.ctx.waitPollMs ?? 200));
    }
  }
}
