import { randomBytes } from 'node:crypto';
import type { ApprovalPayload } from '../approvals.js';
import type { AuditEntry } from '../audit-log.js';
import type { CardSpec } from './host-journal-ops.js';

/**
 * The `mcp-write` Ask (docs/system/self-hosted-cloud.md §2.6, §17.4, T5c).
 *
 * A destructive tool call under `ask` is held while Needs you asks "Allow
 * `<tool>` on `<server>`?". Only a person's device-signed answer approves it:
 * the answer arrives as an `approval` operation inside an E2E session, and
 * the host's owner check (`checkApproval`, §19.1 R5) has already verified the
 * signature, the enrolled signer, this host and boot, the expiry and the
 * nonce, and that every field equals the card, before {@link answered} runs.
 * Nothing a workspace can send reaches this: there is no answer route on 8791.
 *
 * An approval covers one exact call (server, tool, the SHA-256 of the
 * canonical arguments, workspace and launch), in this boot, until its expiry,
 * once. The spent nonces live in memory: they only need to outlast the boot,
 * because an approval signed for an earlier boot is refused anyway (a restart
 * or a restored snapshot draws a new boot).
 *
 * An answer that arrives after its held call gave up (the agent disconnected)
 * stays outstanding until it expires; the same exact call from the same
 * launch then uses it once.
 */

export type McpWriteCall = {
  serverId: string;
  serverName: string;
  tool: string;
  argsSha256: string;
  argsSummary: string;
  workspace: string;
  launch: string;
  /**
   * Where the call goes: the server's URL and credential version
   * (`mcpDestination`). Not in the signed payload (§19.1 R5 is fixed); the
   * host binds each card and approval to it, so an approval never carries over
   * to a replaced server.
   */
  destination: string;
};

export type GateOutcome =
  | { ok: true; outcome: 'approved' | 'approved-outstanding'; askId: string; nonce: string }
  | { ok: false; outcome: 'denied' | 'timeout' | 'abandoned' | 'locked'; askId: string | null };

export type GateHost = {
  readonly boot: string;
  now(): number;
  audit(event: string, data: AuditEntry['data']): void;
  raiseCard(card: CardSpec): void;
  resolveCard(askId: string, by: string): void;
};

type Waiter = (outcome: GateOutcome) => void;
type Pending = { call: McpWriteCall; timer: ReturnType<typeof setTimeout>; waiter: Waiter | null };
type Approval = { askId: string; payload: Extract<ApprovalPayload, { kind: 'mcp-write' }>; signer: string; destination: string };

/** A held call waits this long for a person (§2.6). */
export const MCP_WRITE_ASK_MS = 10 * 60_000;

const sameCall = (p: Approval['payload'], c: McpWriteCall) =>
  p.serverId === c.serverId && p.tool === c.tool && p.argsSha256 === c.argsSha256 && p.workspace === c.workspace && p.launch === c.launch;

export class McpWriteGate {
  private readonly pending = new Map<string, Pending>();
  private readonly approvals = new Map<string, Approval>();
  private readonly spent = new Set<string>();

  constructor(
    private readonly host: GateHost,
    /** How long a held call waits (tests shorten it). */
    public askMs: number = MCP_WRITE_ASK_MS,
  ) {}

  /** Why this approval cannot be used for this call now, or null. */
  private unusable(a: Approval, call: McpWriteCall): 'other-boot' | 'expired' | 'nonce-used' | 'ask-mismatch' | 'destination-changed' | null {
    if (a.payload.boot !== this.host.boot) return 'other-boot';
    if (a.destination !== call.destination) return 'destination-changed';
    if (a.payload.expiresAt <= this.host.now()) return 'expired';
    if (this.spent.has(a.payload.nonce)) return 'nonce-used';
    if (!sameCall(a.payload, call)) return 'ask-mismatch';
    return null;
  }

  /** Spend an approval on this call, or say why it cannot be. */
  private consume(a: Approval, call: McpWriteCall): ReturnType<McpWriteGate['unusable']> {
    const why = this.unusable(a, call);
    if (why) return why;
    this.spent.add(a.payload.nonce);
    return null;
  }

  private refusedApproval(a: Approval, reason: string): void {
    this.host.audit('mcp-approval-refused', { askId: a.askId, server: a.payload.serverId, tool: a.payload.tool, reason, nonce: a.payload.nonce });
  }

  /** Hold this call for a person's signed answer (or use one already given for exactly this call). */
  request(call: McpWriteCall, signal: AbortSignal): Promise<GateOutcome> {
    // An answer that outlived its held call: the same exact call may use it, once.
    for (const a of this.approvals.values()) {
      if (!sameCall(a.payload, call)) continue;
      const why = this.consume(a, call);
      if (!why) {
        // Kept, spent, until it expires: a repeat of this call is refused as `nonce-used` and asks again.
        return Promise.resolve({ ok: true, outcome: 'approved-outstanding', askId: a.askId, nonce: a.payload.nonce });
      }
      this.refusedApproval(a, why);
      if (why !== 'nonce-used') this.approvals.delete(a.askId);
    }
    this.prune();
    if (signal.aborted) return Promise.resolve({ ok: false, outcome: 'abandoned', askId: null });
    const askId = `mcp-${randomBytes(12).toString('hex')}`;
    return new Promise<GateOutcome>((resolve) => {
      const settle = (outcome: GateOutcome) => {
        signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        // The card stays open: a late answer is kept for the same exact call.
        const p = this.pending.get(askId);
        if (p) p.waiter = null;
        settle({ ok: false, outcome: 'abandoned', askId });
      };
      const timer = setTimeout(() => {
        const p = this.pending.get(askId);
        this.pending.delete(askId);
        this.host.resolveCard(askId, 'expired');
        this.host.audit('mcp-ask-expired', { askId, server: call.serverId, tool: call.tool });
        p?.waiter?.({ ok: false, outcome: 'timeout', askId });
      }, this.askMs);
      timer.unref?.();
      this.pending.set(askId, { call, timer, waiter: settle });
      signal.addEventListener('abort', onAbort, { once: true });
      this.host.raiseCard({
        askId,
        kind: 'mcp-write',
        fields: { serverId: call.serverId, tool: call.tool, argsSha256: call.argsSha256, workspace: call.workspace, launch: call.launch },
        display: { title: `Allow ${call.tool} on ${call.serverName}?`, detail: call.argsSummary },
      });
      this.host.audit('mcp-ask', { askId, server: call.serverId, tool: call.tool, argsSha256: call.argsSha256, workspace: call.workspace, launch: call.launch });
    });
  }

  /**
   * A person's answer to an `mcp-write` card, already checked by the owner
   * (`checkApproval`) and committed (journal, receipt). An allow is spent at
   * once by the held call, or kept for its exact call until it expires.
   */
  answered(askId: string, payload: ApprovalPayload, signer: string): void {
    if (payload.kind !== 'mcp-write') return;
    const pending = this.pending.get(askId);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(askId);
    }
    if (payload.decision !== 'allow') {
      pending?.waiter?.({ ok: false, outcome: 'denied', askId });
      return;
    }
    // Bound to the destination its card was raised for; with no card held here, nothing to bind, so nothing is kept.
    if (!pending) return;
    const approval: Approval = { askId, payload, signer, destination: pending.call.destination };
    // Kept until it expires, spent or not: a repeat of the call it covered is refused as `nonce-used`.
    this.approvals.set(askId, approval);
    if (pending?.waiter) {
      const why = this.consume(approval, pending.call);
      if (!why) {
        pending.waiter({ ok: true, outcome: 'approved', askId, nonce: payload.nonce });
        return;
      }
      this.refusedApproval(approval, why);
      pending.waiter({ ok: false, outcome: 'denied', askId });
    }
  }

  /**
   * A server's destination changed (a new URL or credentials, a re-push, a
   * revoke: `current` null). Its open cards are withdrawn and its held calls
   * end; its outstanding approvals are dropped. The next call asks again.
   */
  retarget(destinationOf: (serverId: string) => string | null): void {
    for (const [askId, p] of this.pending) {
      if (destinationOf(p.call.serverId) === p.call.destination) continue;
      clearTimeout(p.timer);
      this.pending.delete(askId);
      this.host.resolveCard(askId, 'withdrawn');
      this.host.audit('mcp-ask-withdrawn', { askId, server: p.call.serverId, tool: p.call.tool, reason: 'destination-changed' });
      p.waiter?.({ ok: false, outcome: 'abandoned', askId });
    }
    for (const [askId, a] of this.approvals) {
      if (destinationOf(a.payload.serverId) === a.destination) continue;
      this.approvals.delete(askId);
      this.refusedApproval(a, 'destination-changed');
    }
  }

  /** Lock, or the host stopping: every held call fails and nothing outstanding survives. */
  endAll(): void {
    for (const [askId, p] of this.pending) {
      clearTimeout(p.timer);
      p.waiter?.({ ok: false, outcome: 'locked', askId });
    }
    this.pending.clear();
    this.approvals.clear();
  }

  /** Held calls (tests). */
  get held(): string[] {
    return [...this.pending.keys()];
  }

  private prune(): void {
    const now = this.host.now();
    for (const [id, a] of this.approvals) {
      if (a.payload.expiresAt > now) continue;
      this.approvals.delete(id);
    }
  }
}
