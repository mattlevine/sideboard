import { slotAccepts, type CloudHarnessId } from '../harnesses.js';
import type { AppMessage } from '../channel.js';
import { opFingerprint, RECEIPT_TTL_MS } from '../op-envelope.js';
import { checkApproval, parseSignedApproval, type ApprovalAsk } from '../approvals.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import type { Receipt, VaultItem } from './host-store.js';
import { cardText } from './host-card-text.js';
import { openCards, resolveCard } from './host-journal-ops.js';
import { localMcpItemReason } from '../mcp-address.js';
import { carriesGithubToken, isFlyCredential, WITHHELD_CREDENTIAL_REASON, withheldMcpReason } from '../github/credentials.js';
import { applyCloudMcpPolicyChange, parseCloudMcpPolicyChange, parseCloudMcpServerValue } from '../mcp-item.js';
import { adoptPushedMcpGrants } from './mcp-vault.js';
import { holdForMac } from './host-queue.js';
import { storeSignIn } from './host-sign-in.js';
import { CLAUDE_TOKEN_ENV, cleanClaudeToken, CODEX_AUTH_ENV, isSignInService, NOT_A_CLAUDE_TOKEN } from '../sign-in.js';
import { parseCodexAuth } from '../codex-auth.js';
import { codexSignIns } from './codex-sign-in.js';
import { keepFirstMessage } from './first-message.js';
import { dismissUnsent } from './host-chats.js';
import { retireConnections } from './connection-release.js';

export const NO_WORKSPACES_REASON = 'Your cloud host has no workspaces yet. Run sideboard cloud deploy --workspaces on the Mac that deployed it.';

/**
 * Operations with durable receipts (docs/system/self-hosted-cloud.md §18.3,
 * §19.1 R2), step 6 of the reconnect order.
 *
 * `op { opId, kind, target, principal, payload, fp, createdAt, approval? }`
 * → `op-result { opId, state, outcome? }`. The owner (S1: `host`) writes the
 * receipt with the effect: a push's receipt is sealed in the same vault write
 * as the items; an answer to a stack card is journaled (`ask-resolved`)
 * first, then its receipt, so a receipt never claims an answer the journal
 * lacks. A duplicate `opId` with the same `fp` gets the stored receipt and
 * runs nothing; a different `fp` is refused (`opId-reused`).
 *
 * `op-status { ops: [{ opId, owner }] }` is answered by each named owner,
 * never from memory: `none` for an unknown `opId`, `owner-offline` for an
 * owner this host does not run (S2's workspace hosts).
 */

const OP_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_PUSH = 500;
const MAX_VALUE = 64 * 1024;
const ITEM_KINDS = new Set<VaultItem['kind']>(['env', 'cli', 'connector', 'mcp', 'harness']);

function parseItem(raw: unknown): VaultItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const id = str(r.id, 300);
  const name = str(r.name, 200);
  const value = str(r.value, MAX_VALUE);
  const project = typeof r.project === 'string' && r.project.length <= 1024 ? r.project : null;
  const version = typeof r.version === 'number' && Number.isSafeInteger(r.version) && r.version >= 1 ? r.version : null;
  if (!id || !name || !value || project === null || version === null) return null;
  if (typeof r.kind !== 'string' || !ITEM_KINDS.has(r.kind as VaultItem['kind'])) return null;
  const cloudOnly = r.cloudOnly === true;
  return { id, name, value, project, version, kind: r.kind as VaultItem['kind'], ...(r.kind === 'harness' && typeof r.harness === 'string' ? { harness: r.harness as CloudHarnessId } : {}), cloudOnly, ...(cloudOnly && r.cloudOnlyConfirmed === true ? { cloudOnlyConfirmed: true } : {}) };
}

/** Every receipt this host holds, from both stores, without the expired ones. */
function receiptFor(host: CloudHost, opId: string): Receipt | null {
  const r = host.store.receipts()[opId] ?? (host.locked ? undefined : host.store.vault().receipts?.[opId]);
  return r && host.now() - r.at <= RECEIPT_TTL_MS ? r : null;
}

function fresh(host: CloudHost, receipts: Record<string, Receipt> = {}): Record<string, Receipt> {
  const keep: Record<string, Receipt> = {};
  for (const [id, r] of Object.entries(receipts)) if (host.now() - r.at <= RECEIPT_TTL_MS) keep[id] = r;
  return keep;
}

function result(r: Receipt): Record<string, unknown> {
  return { type: 'op-result', opId: r.opId, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) };
}

export function handleOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const refuse = (reason: string) => host.reply(channel, { type: 'op-result', opId: message.opId, state: 'refused', outcome: { reason } });
  const { opId, kind, target, principal, payload, fp } = message as Record<string, unknown>;
  if (typeof opId !== 'string' || !OP_ID.test(opId) || typeof kind !== 'string' || typeof target !== 'string' || typeof fp !== 'string') return refuse('malformed operation');
  if (typeof principal !== 'string' || principal !== row.client) return refuse('principal is not this session’s device');
  if (opFingerprint({ kind, target, principal, payload }) !== fp) return refuse('fingerprint does not match');
  const prior = receiptFor(host, opId);
  if (prior) {
    host.reply(channel, prior.fp === fp ? result(prior) : { type: 'op-result', opId, state: 'refused', outcome: { reason: 'opId-reused' } });
    return;
  }
  if (target.startsWith('workspace:')) {
    // §18.3: the workspace host owns this transition and its receipt. The router passes the opId through.
    const hooks = host.workspaceHooks;
    if (!hooks) return refuse(`no owner ${target} on this host`);
    const wake = (payload as { wake?: unknown } | null)?.wake !== false;
    void hooks.forward(target.slice('workspace:'.length), { opId, kind, target, principal, payload, fp, createdAt: message.createdAt }, wake).then((r) =>
      host.reply(channel, { type: 'op-result', opId, state: String(r.state ?? 'unknown'), ...(r.outcome ? { outcome: r.outcome } : {}) }),
    );
    return;
  }
  if (target !== 'host') return refuse(`no owner ${target} on this host`);
  const at = host.now();

  if (kind === 'push') {
    if (row.client !== host.state.owner) return refuse('only the owner Mac pushes secrets');
    const raws = Array.isArray((payload as { items?: unknown })?.items) ? ((payload as { items: unknown[] }).items).slice(0, MAX_PUSH) : [];
    const vault = host.store.vault();
    const stored: string[] = [];
    const refused: { id: string; reason: string }[] = [];
    const revoked = new Set(host.state.revoked);
    for (const raw of raws) {
      const item = parseItem(raw);
      if (!item) {
        refused.push({ id: String((raw as { id?: unknown })?.id ?? ''), reason: 'invalid item' });
        continue;
      }
      const value = item.kind === 'mcp' ? parseCloudMcpServerValue(item.value) : null;
      const local = value ? (localMcpItemReason(value) ?? withheldMcpReason(value)) : null;
      if (revoked.has(`${item.id}@${item.version}`)) refused.push({ id: item.id, reason: 'that version is revoked' });
      // §22: the subscription sign-in has its own operation and one place in the vault.
      else if (item.name === CLAUDE_TOKEN_ENV || item.name === CODEX_AUTH_ENV || item.id.startsWith('signin:')) refused.push({ id: item.id, reason: 'Add a subscription sign-in in Settings → Cloud, not as a key' });
      // M1 (§23.4): from this host, a local or private address is this host's own network, whichever Mac sent it.
      // S4 (§2.5): and a GitHub server would act with the person's own sign-in.
      else if (local) refused.push({ id: item.id, reason: local });
      // S4 (§2.5): a GitHub, Fly or Sprites token is not kept here at all: a Fly or Sprites name, or any token a value holds.
      // A key that only has GitHub's name is kept and withheld at launch, where the placeholder takes its name.
      else if ((item.kind === 'env' || item.kind === 'cli' || item.kind === 'harness') && (carriesGithubToken(item.value) || isFlyCredential(item.name, item.value))) refused.push({ id: item.id, reason: WITHHELD_CREDENTIAL_REASON });
      // H0 (§27.3): a harness's credential slot names its owner, and carries only the names that owner reads.
      else if (item.kind === 'harness' && !slotAccepts(item.harness, item.name)) refused.push({ id: item.id, reason: 'a harness credential names its harness and a variable that harness reads' });
      else {
        const i = vault.items.findIndex((v) => v.id === item.id);
        if (i >= 0 && vault.items[i]!.version >= item.version) refused.push({ id: item.id, reason: 'not newer than the stored version' });
        else {
          // A new token leaves the old one valid at the vendor: it stays withheld from launches.
          if (i >= 0 && vault.items[i]!.value !== item.value) vault.retiredConnections = retireConnections(vault, [vault.items[i]!]).retiredConnections;
          if (i >= 0) vault.items[i] = item;
          else vault.items.push(item);
          stored.push(item.id);
        }
      }
    }
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: { stored, refused }, at };
    // An MCP sign-in becomes this host's grant in the same write (S3), so no later push can drop it.
    const { next, replaced } = adoptPushedMcpGrants(vault, stored, at);
    // The effect and its receipt are one sealed write.
    host.store.saveVault({ ...next, receipts: { ...fresh(host, vault.receipts), [opId]: receipt } });
    host.mcpBroker.grantsDropped(replaced);
    for (const item of next.items) if (stored.includes(item.id)) host.audit('secret-pushed', { id: item.id, name: item.name, project: item.project, kind: item.kind, version: item.version, opId });
    for (const r of refused) host.audit('push-refused', { id: r.id, reason: r.reason, opId });
    host.crashPoint('after-op-commit');
    host.reply(channel, result(receipt));
    return;
  }
  if (kind === 'approval') return answerCard(host, channel, row, opId, fp, payload, at);
  if (kind === 'mac-message') {
    const refused = holdForMac(host, row.client, opId, payload, at);
    if (refused) return refuse(refused);
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: {}, at };
    host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
    host.reply(channel, result(receipt));
    return;
  }
  if (kind === 'mac-defaults') {
    if (row.client !== host.state.owner) return refuse('only the owner Mac sets the default permissions');
    const { autonomy, at: set } = (payload ?? {}) as { autonomy?: unknown; at?: unknown };
    if ((autonomy !== 'default' && autonomy !== 'full') || typeof set !== 'number' || !Number.isFinite(set)) return refuse('invalid mac-defaults');
    // An older one replayed after a newer one changes nothing.
    if (!((host.store.macDefaults().at ?? 0) > set)) host.store.saveMacDefaults({ autonomy, at: set });
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: {}, at };
    host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
    host.reply(channel, result(receipt));
    return;
  }
  if (kind === 'sign-in' || kind === 'sign-in-device') {
    // §22.3: the owner Mac hands over the person's sign-in, or asks for a device code. It goes into the vault and nowhere else.
    if (row.client !== host.state.owner) return refuse('only the owner Mac adds a sign-in');
    const { service, token, auth } = (payload ?? {}) as { service?: unknown; token?: unknown; auth?: unknown };
    if (!isSignInService(service) || (kind === 'sign-in-device' && service !== 'codex')) return refuse('invalid sign-in');
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: {}, at };
    const vault = host.store.vault();
    const receipts = { ...fresh(host, vault.receipts), [opId]: receipt };
    if (kind === 'sign-in-device') {
      host.store.saveVault({ ...vault, receipts });
      codexSignIns(host).startDeviceLogin();
    } else {
      const login = service === 'codex' ? parseCodexAuth(auth) : null;
      const value = service === 'codex' ? login && JSON.stringify(login) : cleanClaudeToken(token);
      if (!value) return refuse(service === 'codex' ? 'that is not a ChatGPT sign-in from the Codex CLI' : NOT_A_CLAUDE_TOKEN);
      // The effect and its receipt are one sealed write.
      storeSignIn(host, service, value, receipts);
    }
    host.reply(channel, result(receipt));
    return;
  }
  if (kind === 'github-app') {
    // S4: the owner Mac registers or removes one of the person's GitHub Apps, by owner. The code is converted here, so the key only ever exists here.
    if (row.client !== host.state.owner) return refuse('only the owner Mac sets up the GitHub App');
    const { code, remove } = (payload ?? {}) as { code?: unknown; remove?: unknown };
    const change = typeof remove === 'string' ? host.github.remove(remove).then(() => ({})) : typeof code === 'string' ? host.github.register(code).then((app) => ({ app })) : null;
    if (!change) return refuse('invalid github-app');
    const finish = (state: 'applied' | 'refused', outcome: Record<string, unknown>) => {
      const receipt: Receipt = { opId, fp, owner: 'host', state, outcome, at };
      host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
      host.reply(channel, result(receipt));
    };
    void change.then(
      (outcome) => finish('applied', outcome),
      (err: Error) => {
        host.audit('github-app-refused', { client: row.client, opId, reason: err.message.slice(0, 200) });
        finish('refused', { reason: err.message });
      },
    );
    return;
  }
  if (kind === 'mcp-policy') {
    // S3: a server's switch, tool list and marks, or a project's mcp-write mode, from any of the person's devices.
    const change = parseCloudMcpPolicyChange(payload);
    if (!change) return refuse('invalid mcp-policy');
    // Third review of #600: a change reviewed against another version of the policy is not applied.
    if (change.base !== undefined && change.base !== host.mcpBroker.policyView().version) {
      host.audit('mcp-policy-refused', { client: row.client, opId, reason: 'policy changed' });
      return refuse('policy changed, review again');
    }
    const effect = { ...change };
    delete effect.base;
    const vault = host.store.vault();
    const policy = applyCloudMcpPolicyChange(vault.mcp?.policy ?? { servers: {}, projects: {} }, effect);
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: {}, at };
    // The effect and its receipt are one sealed write; the broker re-reads and closes what it withdrew.
    host.store.saveVault({ ...vault, mcp: { ...vault.mcp, policy }, receipts: { ...fresh(host, vault.receipts), [opId]: receipt } });
    host.audit('mcp-policy', {
      client: row.client,
      opId,
      server: change.serverId ?? null,
      enabled: change.enabled ?? null,
      tools: change.tools ? `${change.tools.mode}${'tools' in change.tools ? `:${change.tools.tools.join(',')}` : ''}` : null,
      marks: change.marks ? Object.entries(change.marks).map(([t, m]) => `${t}=${m ?? 'unset'}`) : null,
      project: change.project ?? null,
      mcpWrite: change.mcpWrite ?? null,
    });
    host.reply(channel, result(receipt));
    return;
  }
  if (kind === 'unsent-dismiss') {
    // C11: from any of the person's devices; it clears the notice on all of them.
    const workspaceId = (payload as { workspaceId?: unknown } | null)?.workspaceId;
    if (typeof workspaceId !== 'string') return refuse('invalid unsent-dismiss');
    dismissUnsent(host, workspaceId);
    const receipt: Receipt = { opId, fp, owner: 'host', state: 'applied', outcome: {}, at };
    host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
    return host.reply(channel, result(receipt));
  }
  if (kind === 'assistants') {
    // S3b: Settings → Cloud → Assistants, from any of the person's enrolled devices (never an assistant).
    const p = (payload ?? {}) as Record<string, unknown>;
    const change = {
      ...(typeof p.on === 'boolean' ? { on: p.on } : {}),
      ...(Array.isArray(p.projects) ? { projects: p.projects.filter((x): x is string => typeof x === 'string').slice(0, 256) } : {}),
      ...(typeof p.dailyCreates === 'number' ? { dailyCreates: p.dailyCreates } : {}),
    };
    void host.connector.change(change, row.client!).then((r) => {
      const receipt: Receipt = r.ok ? { opId, fp, owner: 'host', state: 'applied', outcome: {}, at } : { opId, fp, owner: 'host', state: 'refused', outcome: { reason: r.reason }, at };
      host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
      host.reply(channel, result(receipt));
    });
    return;
  }
  // S2b's workspace operations the cloud host owns (`create`, `wake`): the receipt is written with the effect.
  // A host deployed without `--workspaces` has no hooks: say what to run, not a protocol error (docs/cloud-preview.md).
  if (!host.workspaceHooks && (kind === 'create' || kind === 'wake')) return refuse(NO_WORKSPACES_REASON);
  const workspaceOp = host.workspaceHooks?.hostOp(kind, { opId, fp, payload, principal }, { at });
  if (!workspaceOp) return refuse(`unknown operation kind: ${kind}`);
  void workspaceOp.then((done) => {
    if (!done) return refuse(`unknown operation kind: ${kind}`);
    // An ambiguous create keeps no receipt: the retry looks for the machine by its Fly label (§18.3).
    if (done.state === 'unknown') return host.reply(channel, { type: 'op-result', opId, state: 'unknown', outcome: done.outcome });
    // C11: the first message goes to the host with its create.
    if (kind === 'create' && done.state === 'applied') keepFirstMessage(host, payload, principal, done.outcome.workspaceId);
    const receipt: Receipt = { opId, fp, owner: 'host', state: done.state, outcome: done.outcome, at };
    host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
    host.reply(channel, result(receipt));
  });
}

function answerCard(host: CloudHost, channel: string, row: HostSessionRow, opId: string, fp: string, payload: unknown, at: number): void {
  const signed = parseSignedApproval(payload);
  const save = (receipt: Receipt) => {
    // Every refused answer is audited (S3 checks 4, 7, 8): who tried, for which ask, and why.
    if (receipt.state === 'refused') {
      host.audit('approval-refused', {
        client: row.client,
        opId,
        askId: signed?.payload.askId ?? null,
        kind: signed?.payload.kind ?? null,
        reason: String(receipt.outcome?.reason ?? ''),
      });
    }
    host.store.saveReceipts({ ...fresh(host, host.store.receipts()), [opId]: receipt });
    host.crashPoint('after-op-commit');
    host.reply(channel, result(receipt));
  };
  const card = signed ? openCards(host)[signed.payload.askId] : undefined;
  if (!signed || signed.signer !== row.client || signed.payload.nonce !== opId) {
    return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: 'not this device’s signed answer, or opId is not its nonce' }, at });
  }
  // An answer signed in another boot never applies here (T5c, T12c): said as such, before looking for its card.
  if (signed.payload.host === host.identity.publicKey && signed.payload.boot !== host.boot) {
    return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: 'other-boot' }, at });
  }
  if (!card) return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: 'already answered, or no such ask' }, at });
  // R6: only a device that said it can sign this kind answers it.
  if (!row.session.caps?.approvalKinds.includes(card.kind)) return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: 'this device cannot answer that kind of card' }, at });
  const pending = { kind: card.kind, askId: card.askId, ...card.fields } as ApprovalAsk;
  const checked = checkApproval(signed, {
    state: host.state,
    host: host.identity.publicKey,
    boot: host.boot,
    now: at,
    nonceUsed: (nonce) => receiptFor(host, nonce) !== null,
    pending,
  });
  if (!checked.ok) return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: checked.reason }, at });
  // A sealed card's words travel beside the journal: without them the person would allow what they cannot see.
  if (checked.decision === 'allow' && card.display?.sealed && !cardText(host, card.askId)) return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: 'this request’s details could not be read' }, at });
  // S3b: an expired consent, or an assistant's card signed by anyone but a phone, is refused before any receipt applies.
  const gate = host.connector?.precommit(card, checked.signer);
  if (gate) return save({ opId, fp, owner: 'host', state: 'refused', outcome: { reason: gate }, at });
  // First valid answer wins: the journal records it, then the receipt.
  resolveCard(host, card.askId, row.client!, { decision: checked.decision, opId });
  host.audit('card-answered', { askId: card.askId, kind: card.kind, decision: checked.decision, client: row.client, opId });
  save({ opId, fp, owner: 'host', state: 'applied', outcome: { decision: checked.decision, askId: card.askId }, at });
  // After the commit: an mcp-write answer releases (or refuses) the call it holds.
  host.mcpBroker.cardAnswered(card, checked.payload, checked.signer);
  // S4: and a merge answer the workspace's held merge (an assistant's merge card is not the proxy's).
  if (card.kind === 'merge') host.github.answered(card.askId, checked.payload);
  // S3b: a consent, or an assistant's merge or archive ask, takes effect only here, after the commit.
  if (card.kind === 'connector-consent' || card.kind === 'merge' || card.kind === 'archive') host.connector?.cardAnswered(card, checked.payload, checked.signer);
}

export async function handleOpStatus(host: CloudHost, channel: string, message: AppMessage): Promise<void> {
  const asked = Array.isArray(message.ops) ? (message.ops as { opId?: unknown; owner?: unknown }[]).slice(0, 500) : [];
  // Workspace owners are asked themselves (woken only with `wake: true`), never answered from memory.
  const byWorkspace = new Map<string, { opId: string; owner: string }[]>();
  for (const q of asked) {
    const owner = String(q.owner ?? '');
    if (owner.startsWith('workspace:')) byWorkspace.set(owner, [...(byWorkspace.get(owner) ?? []), { opId: String(q.opId ?? ''), owner }]);
  }
  const fromWorkspaces = new Map<string, Record<string, unknown>>();
  for (const [owner, ops] of byWorkspace) {
    const rows = host.workspaceHooks ? await host.workspaceHooks.opStatus(owner.slice('workspace:'.length), ops, message.wake === true) : ops.map((o) => ({ ...o, state: 'owner-offline' }));
    for (const r of rows) fromWorkspaces.set(String(r.opId), r);
  }
  const results = asked.map((q) => {
    if (String(q.owner ?? '').startsWith('workspace:')) return fromWorkspaces.get(String(q.opId ?? '')) ?? { opId: String(q.opId ?? ''), owner: String(q.owner ?? ''), state: 'owner-offline' };
    const opId = String(q.opId ?? '');
    const owner = String(q.owner ?? '');
    if (owner !== 'host') return { opId, owner, state: 'owner-offline' };
    const r = receiptFor(host, opId);
    return r ? { opId, owner, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) } : { opId, owner, state: 'none' };
  });
  host.reply(channel, { type: 'op-status', results });
}
