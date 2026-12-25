import { randomBytes } from 'node:crypto';
import type { ApprovalPayload } from '../approvals.js';
import type { GateHost } from '../host/mcp-write-gate.js';
import type { MergeMethod } from './policy.js';

/**
 * The merge Ask (docs/system/self-hosted-cloud.md §2.5, §16 S4 checks 4, 10,
 * 11): a merge is held while Needs you asks the person, and only their
 * device-signed answer lets it through. The `approval` operation has already
 * verified the signature, the signer, this host and boot, the expiry, the
 * nonce and that every field equals the card (`checkApproval`) before
 * {@link answered} runs. Nothing a workspace sends reaches this.
 *
 * An approval covers one exact merge (repo, PR, base, head commit, method,
 * workspace), in this boot, until its expiry, once. An answer that arrives
 * after the held call gave up (an agent's command timeout) is kept for the
 * same exact merge until it expires.
 */

export type MergeAsk = { repo: string; pr: number; base: string; headSha: string; method: MergeMethod; workspace: string };

export type MergeOutcome =
  | { ok: true; askId: string; nonce: string }
  | { ok: false; reason: 'denied' | 'not-approved' | 'abandoned' | 'locked' | 'expired'; askId: string | null };

type Pending = { ask: MergeAsk; timer: ReturnType<typeof setTimeout>; waiter: ((o: MergeOutcome) => void) | null };
type Kept = { askId: string; ask: MergeAsk; nonce: string; boot: string; expiresAt: number; spent: boolean };

export const MERGE_ASK_MS = 10 * 60_000;

const sameMerge = (a: MergeAsk, b: MergeAsk) =>
  a.repo.toLowerCase() === b.repo.toLowerCase() && a.pr === b.pr && a.base === b.base && a.headSha === b.headSha && a.method === b.method && a.workspace === b.workspace;

export class MergeGate {
  private readonly pending = new Map<string, Pending>();
  private readonly kept = new Map<string, Kept>();

  constructor(
    private readonly host: GateHost,
    public askMs: number = MERGE_ASK_MS,
  ) {}

  private refused(k: Kept, reason: string, wanted: MergeAsk): void {
    this.host.audit('merge-approval-refused', { askId: k.askId, repo: wanted.repo, pr: wanted.pr, approvedPr: k.ask.pr, reason, nonce: k.nonce });
  }

  /** Spend a kept approval on this merge, if one is for exactly it. Every other one of this workspace is audited as not fitting. */
  private spend(ask: MergeAsk): Kept | null {
    for (const [askId, k] of this.kept) {
      if (k.ask.workspace !== ask.workspace) continue;
      const why = k.boot !== this.host.boot ? 'other-boot' : k.expiresAt <= this.host.now() ? 'expired' : !sameMerge(k.ask, ask) ? 'ask-mismatch' : k.spent ? 'nonce-used' : null;
      if (!why) {
        k.spent = true;
        return k;
      }
      this.refused(k, why, ask);
      if (why === 'expired' || why === 'other-boot') this.kept.delete(askId);
    }
    return null;
  }

  /** Hold this merge for the person's signed answer, or use one already given for exactly it. */
  request(ask: MergeAsk, display: { title: string; detail: string }, signal: AbortSignal): Promise<MergeOutcome> {
    const ready = this.spend(ask);
    if (ready) return Promise.resolve({ ok: true, askId: ready.askId, nonce: ready.nonce });
    if (signal.aborted) return Promise.resolve({ ok: false, reason: 'abandoned', askId: null });
    return new Promise<MergeOutcome>((resolve) => {
      // The same merge asked again while its card is open (the agent retried): one card, the newest call holds it.
      let entry = [...this.pending].find(([, p]) => sameMerge(p.ask, ask));
      if (!entry) {
        const askId = `ghm-${randomBytes(12).toString('hex')}`;
        const timer = setTimeout(() => {
          const p = this.pending.get(askId);
          this.pending.delete(askId);
          this.host.resolveCard(askId, 'expired');
          this.host.audit('merge-ask-expired', { askId, repo: ask.repo, pr: ask.pr });
          p?.waiter?.({ ok: false, reason: 'not-approved', askId });
        }, this.askMs);
        timer.unref?.();
        const fresh: Pending = { ask, timer, waiter: null };
        this.pending.set(askId, fresh);
        entry = [askId, fresh];
        this.host.raiseCard({ askId, kind: 'merge', fields: { ...ask }, display: { ...display, origin: 'workspace' } });
        this.host.audit('merge-ask', { askId, repo: ask.repo, pr: ask.pr, base: ask.base, headSha: ask.headSha, method: ask.method, workspace: ask.workspace });
      }
      const [askId, pending] = entry;
      const settle = (o: MergeOutcome) => {
        signal.removeEventListener('abort', onAbort);
        resolve(o);
      };
      const onAbort = () => {
        // The card stays open: a late answer is kept for the same merge.
        if (pending.waiter === settle) pending.waiter = null;
        settle({ ok: false, reason: 'abandoned', askId });
      };
      pending.waiter?.({ ok: false, reason: 'abandoned', askId });
      pending.waiter = settle;
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** The person's answer to a merge card this gate raised, already checked and committed. */
  answered(askId: string, payload: ApprovalPayload): void {
    const pending = this.pending.get(askId);
    if (!pending || payload.kind !== 'merge') return;
    clearTimeout(pending.timer);
    this.pending.delete(askId);
    if (payload.decision !== 'allow') {
      pending.waiter?.({ ok: false, reason: 'denied', askId });
      return;
    }
    const kept: Kept = { askId, ask: pending.ask, nonce: payload.nonce, boot: payload.boot, expiresAt: payload.expiresAt, spent: false };
    this.kept.set(askId, kept);
    if (!pending.waiter) return;
    if (kept.expiresAt <= this.host.now()) {
      this.refused(kept, 'expired', pending.ask);
      this.kept.delete(askId);
      pending.waiter({ ok: false, reason: 'expired', askId });
      return;
    }
    kept.spent = true;
    pending.waiter({ ok: true, askId, nonce: kept.nonce });
  }

  /** Lock, or the host stopping: every held merge fails and nothing outstanding survives. */
  endAll(): void {
    for (const [askId, p] of this.pending) {
      clearTimeout(p.timer);
      p.waiter?.({ ok: false, reason: 'locked', askId });
    }
    this.pending.clear();
    this.kept.clear();
  }
}
