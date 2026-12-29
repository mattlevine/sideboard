import { answerCard } from './client-flows.js';
import { refreshRows } from './client-journal.js';
import { openSignInAsks } from './sign-in.js';
import { cloudTurnAsks } from './turn-asks.js';
import type { CloudSignInAsk } from '../sign-in.js';
import type { CloudClient } from './cloud-client.js';

/**
 * A cloud workspace's Asks on any of the person's devices
 * (docs/system/self-hosted-cloud.md §2.5, §2.6, §4): the open cards its
 * destructive tool calls (`mcp-write`, S3) and its merges (`merge`, S4)
 * raised, for Needs you, and the person's
 * answer, signed with this device's enrolled key through `answerCard` (the
 * exact call, this boot, 10 minutes, one nonce). Nothing but that signature
 * approves a held call. The client library: the owner Mac (mac-agent.ts) and
 * the phone (apps/mobile/phone-cloud-asks.ts) both use it. No Node APIs.
 *
 * The host journals each card; a device picks new ones up when it connects
 * and by catching up on the journal every few seconds while its session is
 * open (no change to the §19.1 contract), so a held call waits seconds, not
 * until the next reconnect.
 */

export type CloudMcpAsk = {
  askId: string;
  /** "Allow `<tool>` on `<server>`?", from the host (never signed). */
  title: string;
  /** The arguments, summarized (at most 300 characters). */
  detail: string | null;
  server: string;
  tool: string;
  workspace: string;
  launch: string;
  /** S4: the ask is this merge, not a tool call (`server`, `tool` and `launch` are then empty). */
  merge?: { repo: string; pr: number; base: string; headSha: string };
};

/** Open `mcp-write` and workspace `merge` cards of the host's current boot (an earlier boot's can never be approved). */
export function openMcpAsks(client: CloudClient | null): CloudMcpAsk[] {
  if (!client?.boot) return [];
  return client.state.cards
    .filter((c) => (c.kind === 'mcp-write' || (c.kind === 'merge' && c.display?.origin === 'workspace')) && !c.resolvedBy && c.boot === client.boot)
    .map((c) => ({
      askId: c.askId,
      title: c.display?.title ?? (c.kind === 'merge' ? `Merge PR #${String(c.fields.pr)}?` : `Allow ${String(c.fields.tool)}?`),
      detail: c.display?.detail ?? null,
      server: String(c.fields.serverId ?? ''),
      tool: String(c.fields.tool ?? ''),
      workspace: String(c.fields.workspace ?? ''),
      launch: String(c.fields.launch ?? ''),
      ...(c.kind === 'merge' ? { merge: { repo: String(c.fields.repo ?? ''), pr: Number(c.fields.pr), base: String(c.fields.base ?? ''), headSha: String(c.fields.headSha ?? '') } } : {}),
    }));
}

/** A host notice (docs/cloud-preview.md): the spend or machine-hour budget at 80% or reached, a cap hit, an archive waiting for a device. Information only, nothing to sign. `raised` tells one raise of an id from the next; an older host sends none. */
export type CloudNotice = { askId: string; title: string; raised?: string; /** An automation alert's words, shown under it. */ text?: string };

/** Open notices of any boot: a budget warning is still true after a restart. A device may hide one it has seen (the desktop keeps that locally). */
export function openNotices(client: CloudClient | null): CloudNotice[] {
  return (client?.state.cards ?? [])
    .filter((c) => c.kind === 'notice' && !c.resolvedBy)
    .map((c) => ({ askId: c.askId, title: String(c.fields.title ?? 'A notice from your cloud host'), ...(typeof c.fields.raised === 'string' ? { raised: c.fields.raised } : {}) }));
}

/** What Needs you shows from the host's cards: the asks to answer and the notices to read. */
export function openCloudCards(client: CloudClient | null): { asks: CloudMcpAsk[]; notices: CloudNotice[]; signIns: CloudSignInAsk[] } {
  return { asks: openMcpAsks(client), notices: openNotices(client), signIns: openSignInAsks(client) };
}

/** Sign and send the person's answer. */
export async function answerMcpAsk(client: CloudClient | null, askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  if (!openMcpAsks(client).some((a) => a.askId === askId)) return { ok: false, message: 'That request was already answered or has expired.' };
  try {
    const done = await answerCard(client, askId, decision);
    if (done.view === 'applied') return { ok: true, message: decision === 'allow' ? 'Allowed.' : 'Denied.' };
    if (done.view === 'queued') return { ok: false, message: 'Not delivered yet; it will be sent when your cloud host is back.' };
    return { ok: false, message: `Your cloud host refused the answer (${String(done.outcome?.reason ?? done.view)}).` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Every open card of this boot a person answers here (S3's mcp-write, S3b's consent, merge and archive),
 * the sign-ins asked for, the host's notices, and what cloud turns ask (C12): open, or answered on another device.
 */
const key = (client: CloudClient) =>
  client.state.cards
    .filter((c) => !c.resolvedBy && c.boot === client.boot && ['mcp-write', 'connector-consent', 'merge', 'archive', 'sign-in'].includes(c.kind))
    .map((c) => c.askId)
    // Notices of any boot: nothing to answer, but Needs you lists them.
    .concat(openNotices(client).map((n) => `${n.askId}@${n.raised ?? ''}`))
    .concat(cloudTurnAsks(client).map((t) => `${t.ask.askId}:${t.ask.content ? 1 : 0}:${t.answered ?? ''}`))
    .join(',');

/** Catches up on the journal while a session is open, and reports when the open asks or notices change. */
export class McpAskWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private last = '';

  constructor(
    private readonly client: () => CloudClient | null,
    private readonly onChange: () => void,
    private readonly everyMs = 3000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    const client = this.client();
    if (this.busy || !client?.role || client.hold) return;
    this.busy = true;
    try {
      await client.catchUp();
      await refreshRows(client);
    } catch {
      // The session ended or the host is busy: the next tick (or the reconnect) tries again.
    } finally {
      this.busy = false;
    }
    const now = key(client);
    if (now !== this.last) {
      this.last = now;
      this.onChange();
    }
  }
}
