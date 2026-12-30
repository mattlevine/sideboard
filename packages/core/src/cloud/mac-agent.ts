import { isConnectionItem } from './connection-item.js';
import { connectionIdsAtApproval, MacConnectionShare } from './mac-connectors.js';
import { githubGapNote } from './mac-github.js';
import { macGithubApp } from './mac-github-setup.js';
import { macAssistantsApi } from './mac-assistants.js';
import { cloudApprovalView } from './client/approval-view.js';
import { NO_CLOUD_HOST } from './cloud-create.js';
import { boardRows, processCloudRows, type BoardRow } from './mac-rows.js';
import { markOnChat, readMacCopies, writeChatCloud } from './mac-chat-cloud.js';
import { macMirror } from './mac-mirror-wiring.js';
import { macCloudRuns } from './automation/mac-automations.js';
import { macAutomations } from './automation/mac-wiring.js';
export type { CloudMirrorChange, CloudMirrorView } from './mac-mirror-wiring.js';
import { addClient, answerWorkspaceAsk, approveCloudHost, createCloudWorkspace, workspaceOp, lockCloud, removeClient, resumeSession, revokeSecret, type CloudWorkspaceSpec } from './client/client-flows.js';
import { computeLogState } from './revocation-log.js';
import { lockResultText, revokeState, SPRITES_MAC_HALF_TEXT, type RevokeState } from './client/client-state.js';
import { CloudClient, type WebSocketLike } from './client/cloud-client.js';
import { openNodeSocket } from './client/node-socket.js';
import { cloudHostApproved, MacClientStore, macCloudDir, readMacCloudState, recordOwnerCommit, updateMacCloudState } from './mac-state.js';
import { defaultSpritesMacDeps, followForgottenDevice, limitNewWorkspaces, lockSpritesText, type SpritesMacDeps } from './cli/sprites-mac.js';
import { connectionOfItem, connectorSecretRows, deleteConnectorKey, followConnectorRevokes, rotateChangedConnectors, routeConnectorKeys } from './cli/sprites-connectors.js';
export { cloudStackView, type CloudStackView } from './mac-stack-view.js';
import { changeCloudMcpPolicy, checkCloudMcpAddresses, cloudMcpServers, mcpLeftOutReason } from './mac-mcp.js';
import { ackMcpNotice, MacMcpShare } from './mac-mcp-share.js';
import { mcpItemId, type CloudMcpPolicyChange } from './mcp-item.js';
import { cloudCandidates, splitLeftOut, type CloudCandidate } from './mac-candidates.js';
import type { PolicyConfirmation } from './mcp-policy-widen.js';
import { MacPushes, MacSecretSource, pushedItemName, type Pushed } from './mac-pushed.js';
import { answerMcpAsk, McpAskWatcher, openCloudCards } from './client/mcp-asks.js';
import { macSignIns } from './mac-sign-in.js';
import { macCloudDocs } from './mac-docs.js';
import { oneAtATime } from './one-at-a-time.js';

/**
 * The desktop's client role for the cloud host (docs/system/self-hosted-cloud.md
 * §2.3, §6.2, §9.4). It reads what `deploy` left in `~/.sideboard/cloud/state.json`,
 * connects through this Mac's relay, and:
 * - before approval, runs the owner handshake and the key comparison, and
 *   exposes the Needs you view (Approve only on a byte-for-byte match);
 * - on Approve, binds, records the commit, and pushes the chosen items once;
 * - afterwards resumes on its own (sync + attest), keeps marked items in sync
 *   by version, adds phones, and runs Lock my cloud.
 * Values go only to the cloud host inside the E2E session; the renderer sees names.
 */

export type { CloudCandidate };
import type { MacCloudStatus } from './mac-status.js';
export type { MacCloudStatus };

/** How often the desktop looks for a change `deploy` made to ~/.sideboard/cloud/state.json. */
const WATCH_MS = 1000;
/** Before approval, a host the relay does not list yet (still booting, or a machine update a rerun just finished) is tried again this often. */
const NOT_FOUND_RETRY_MS = 3000;

export class MacCloudAgent {
  private client: CloudClient | null = null;
  private relayKey: string | null = null;
  private mismatch = false;
  private error: string | null = null;
  private lock: MacCloudStatus['lock'] = null;
  private readonly asks = new McpAskWatcher(() => this.client, () => this.changed());
  private unwatchMcp: (() => void) | null = null;
  private readonly pushes = new MacPushes({ client: () => this.client, dir: () => this.dir, candidates: () => this.candidates(), timeoutMs: () => this.opts.opTimeoutMs });
  /** F12: what this Mac mirrors to the cloud host, and its Settings. */
  readonly mirror = macMirror(() => this.client, () => this.dir, () => this.changed(), () => this.mac);
  /** §23: MCP servers are shared with the cloud by default. */
  readonly mcp = new MacMcpShare({ client: () => this.client, dir: () => this.dir, pushes: this.pushes, signIn: () => this.opts.openUrl && { openUrl: this.opts.openUrl, ...this.opts.mcpSignIn }, changed: () => this.changed() });
  /** §28: connected Vercel and Supabase tokens are shared with the cloud by default. */
  readonly connections = new MacConnectionShare({ client: () => this.client, dir: () => this.dir, pushes: this.pushes, changed: () => this.changed(), recopy: () => this.mirror.changedElsewhere() });
  readonly signIn = macSignIns(() => this.client, () => this.changed());
  readonly automations = macAutomations(() => this.client, () => this.dir);
  /** S4: the GitHub App steps, for Settings → Cloud and the Lead. */
  readonly github = macGithubApp(() => this.client, () => this.opts.openUrl);
  readonly docs = macCloudDocs(() => this.client);
  readonly cloudRuns = macCloudRuns({ client: () => this.client, dir: () => this.dir, changed: () => this.changed() }); // F17

  constructor(
    private readonly opts: {
      relayUrl: string;
      accountToken: string;
      dir?: string;
      openSocket?: (url: string) => WebSocketLike;
      onChange?: (status: MacCloudStatus) => void;
      /** How long one operation waits for the host before it stays queued (default 10 s). */
      opTimeoutMs?: number;
      /** Opens the system browser for an MCP server's cloud sign-in (S3). */
      openUrl?: (url: string) => void | Promise<void>;
      mcpSignIn?: { clientMetadataUrl?: string | null; callbackPort?: number }; // tests
      rowsPollMs?: number; // tests: the cloud-row poll (default 5 s)
      /** The Mac's logins for the Sprites half of Lock (default: `fly auth token`); tests point it at a fake. */
      spritesMac?: SpritesMacDeps;
    },
  ) {}

  private get dir(): string {
    return this.opts.dir ?? macCloudDir();
  }

  get cloudDir(): string { return this.dir; } // prettier-ignore

  status(): MacCloudStatus {
    const state = readMacCloudState(this.dir);
    const c = this.client;
    return {
      configured: Boolean(state.relay?.deviceId),
      deviceId: state.relay?.deviceId ?? null,
      online: c?.hostOnline ?? false,
      role: c?.role ?? null,
      hold: c?.hold ?? true,
      view: cloudApprovalView({ ownerBound: Boolean(state.ownerBound), execKey: state.execKey ?? null, hasOwnerSecret: Boolean(state.ownerSecret), relayKey: this.relayKey, mismatch: this.mismatch }),
      error: this.error,
      lock: this.lock,
      ...this.cloudRuns.withAlerts(openCloudCards(c)),
      queued: this.mirror.queue.held(), lead: markOnChat(this.mirror.leadViews(), this.mirror.lead.stalled()), askToCopy: this.mirror.ask(), copyingNotice: this.mirror.notice(),
      mcpShare: this.mcp.view(), connections: this.connections.view(),
      ...this.assistants.status(c), // S3b: assistants' consent, merge and archive cards, shown here and answered on the phone
    };
  }

  /** Settings → Cloud (S3): the MCP policy, and one change to it. */
  mcpPolicy = () => this.mcp.policy();
  setMcpPolicy = (change: CloudMcpPolicyChange, confirmed?: PolicyConfirmation | null) => changeCloudMcpPolicy(this.client, change, confirmed);
  /** S3b: Settings → Cloud → Assistants, Needs you's info-only rows, and the Lead's adopt_chat (mac-assistants.ts). */
  readonly assistants = macAssistantsApi(() => this.client, () => this.changed());
  /** The person's Allow or Deny for an `mcp-write` ask, signed with this Mac's key (§4). */
  async answerAsk(askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
    const result = await answerMcpAsk(this.client, askId, decision);
    this.changed();
    return result;
  }

  private changed(): void {
    this.opts.onChange?.(this.status());
  }

  /** Connect and run whatever the state calls for: the owner handshake, or resume. */
  private watch: ReturnType<typeof setInterval> | null = null;
  private seen = '';
  private startedAt = 0;

  /**
   * What `deploy` writes that changes this Mac's role: a new device or identity
   * key, or (only before approval) a new owner secret from a re-pair. Approval
   * itself and the secret's removal after it are not changes of role.
   */
  private fingerprint(): string {
    const s = readMacCloudState(this.dir);
    return [s.relay?.deviceId ?? '', s.execKey ?? '', s.ownerBound ? this.seen.split('|')[2] ?? '' : (s.ownerSecret ?? '')].join('|');
  }

  async start(): Promise<void> {
    // An already-open desktop picks up a deploy (or a re-pair) without a restart.
    this.seen = '';
    this.seen = this.fingerprint();
    this.startedAt = Date.now();
    this.watch ??= setInterval(() => {
      try {
        const notYet = this.error === 'cloud host not found' && !readMacCloudState(this.dir).ownerBound && Date.now() - this.startedAt >= NOT_FOUND_RETRY_MS;
        if (this.fingerprint() === this.seen && !notYet) {
          // No new host-online will come for a handshake that timed out across a host restart, or for a socket that closed.
          if (this.client && !this.client.role && ((this.client.hostOnline && this.error) || this.client.isClosed())) void this.reconnect(true);
          return;
        }
      } catch {
        return;
      }
      this.reconnect.drop(); // a queued pass was for this client: run on the next, still connecting, it would dial twice
      this.client?.close();
      this.client = null;
      this.mismatch = false;
      this.relayKey = null;
      this.error = null;
      this.start().catch((err: unknown) => {
        this.error = err instanceof Error ? err.message : String(err);
      });
    }, WATCH_MS);
    this.watch.unref?.();
    const state = readMacCloudState(this.dir);
    if (!cloudHostApproved(this.dir)) this.syncChatCloud(null); // no host: no chat is in the cloud
    if (!state.relay?.deviceId || !this.opts.accountToken) return;
    const owner = !state.ownerBound && Boolean(state.ownerSecret && state.execKey);
    this.client = new CloudClient({
      relayUrl: this.opts.relayUrl,
      deviceId: state.relay.deviceId,
      credentials: { accountToken: this.opts.accountToken },
      store: new MacClientStore(this.dir),
      secrets: new MacSecretSource(this.pushes, { dir: () => this.dir, candidates: () => this.candidates() }),
      openSocket: this.opts.openSocket ?? openNodeSocket,
      mode: owner ? 'owner' : 'enrolled',
      // After approval, a host restart is resumed with no tap (sync, attest, audit).
      autoResume: !owner,
      ...(state.ownerSecret ? { ownerSecret: state.ownerSecret } : {}),
      ...(state.execKey ? { execKey: state.execKey } : {}),
      onEvent: (event) => {
        // A push the outbox finished, here or in the replay after a restart: record what the host stored.
        if (event.kind === 'op' && event.op.kind === 'push' && event.done.view === 'applied') {
          this.pushes.recordOp(event.op.payload, (event.done.outcome?.stored ?? []) as string[]);
          this.pushes.kick();
        }
        if (event.kind === 'host-key-mismatch') {
          this.mismatch = true;
          this.relayKey = event.relayKey;
        }
        // The host restarted (an unset secret, a rotation, an upgrade): resume on our own.
        if (event.kind === 'host-online' && event.online) void this.reconnect();
        if (event.kind === 'forgotten') this.followForgotten();
        if (event.kind === 'session-open') this.connections.hostSaid(this.client?.hostLists ?? []), this.mirror.reset(), this.cloudRuns.reset();
        this.changed();
      },
    });
    this.asks.start();
    this.unwatchMcp ??= this.pushes.watch(this.opts.rowsPollMs, () => this.changed()); // rows say what is shared
    this.connections.watch();
    try {
      await this.client.connect();
      if (owner) {
        await this.client.openSession();
        this.relayKey = this.client.hostKey;
      } else {
        await resumeSession(this.client);
        await this.syncSecrets();
        await this.rows();
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (this.error === 'cloud host not found' && readMacCloudState(this.dir).ownerBound) this.followForgotten();
    }
    this.changed();
  }

  private following: Promise<void> | null = null; // the relay forgot this device (a phone Lock): the Sprites half, once
  private followForgotten = () => void (this.automations.forgot(), this.cloudRuns.hostGone(), (this.following ??= followForgottenDevice(this.dir, this.opts.spritesMac).then((t) => void (t && ((this.error = t), this.changed()))).finally(() => (this.following = null))));

  private rowsTimer: ReturnType<typeof setInterval> | null = null;

  private rowsBusy = false;

  /**
   * Cloud workspace rows (S2d): catch up, then refetch, digest and keep archive copies (mac-rows.ts).
   * Every 5 s while connected, one pass at a time, and only for an approved cloud host.
   */
  private async rows(): Promise<void> {
    // The timer runs from the first call; each pass checks for the approval, so approving starts polling (S2d review 15).
    this.rowsTimer ??= setInterval(() => void this.rows(), this.opts.rowsPollMs ?? 5000);
    this.rowsTimer.unref?.();
    const c = this.client;
    void followConnectorRevokes(this.dir, this.mac, c).catch(() => {}); // a connector key revoked on the phone (§21.23)
    if (c) this.syncChatCloud(c); // before the returns: what this Mac took back shows at once, connected or not
    if (!c?.role || c.hold || this.rowsBusy || !cloudHostApproved(this.dir)) return;
    this.rowsBusy = true;
    try {
      await c.catchUp().catch(() => undefined);
      await processCloudRows(c, { dir: this.dir }).catch(() => undefined);
      this.syncChatCloud(c);
      void this.mirror.pass(); // on its own: a long upload does not hold the catch-up
      void this.mcp.checkHost(); // §23: a server switched off there, or a sign-in that stopped working
    } finally {
      this.rowsBusy = false;
    }
    this.changed();
  }

  private copies = (client: CloudClient | null) => readMacCopies(this.dir, client?.state.rows ?? null, this.mirror.leadViews(), this.mirror.lead.stalled());

  private syncChatCloud(client: CloudClient | null): void {
    try {
      if (writeChatCloud(this.dir, this.copies(client))) this.changed();
    } catch {
      // the next pass writes it
    }
  }

  /** Cloud workspaces with something to show here, each chat marked with the chat of this Mac it is (mac-rows.ts). */
  cloudRows(): BoardRow[] {
    if (!cloudHostApproved(this.dir)) return [];
    return boardRows(this.client?.state.rows ?? {}, Object.fromEntries(this.clients().map((c) => [c.publicKey, c.label])), this.client?.device.publicKey ?? '', this.dir, this.copies(this.client));
  }

  /** Answer a cloud workspace's question from this Mac; "Already answered" comes back when another device was first. */
  async answerCloudAsk(workspaceId: string, chatId: string, askId: string, answer: Parameters<typeof answerWorkspaceAsk>[4]): Promise<{ ok: boolean; reason?: string }> {
    if (!cloudHostApproved(this.dir)) return { ok: false, reason: NO_CLOUD_HOST };
    if (!this.client?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
    const done = await answerWorkspaceAsk(this.client, workspaceId, chatId, askId, answer);
    return done.view === 'applied' ? { ok: true } : { ok: false, reason: done.reason ?? done.view };
  }

  /** A host that restarts while this is still reading sends no other notice: it gets its own pass after. */
  private reconnect = oneAtATime(async () => {
    const client = this.client;
    if (!client || client.role || this.mismatch) return;
    try {
      const state = readMacCloudState(this.dir);
      if (state.ownerBound) {
        await resumeSession(client);
        await this.syncSecrets();
        await this.rows();
      } else {
        await client.reattach().then(() => client.openSession());
        this.relayKey = client.hostKey;
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (this.error === 'cloud host not found' && readMacCloudState(this.dir).ownerBound) this.followForgotten();
    } finally {
      this.changed();
    }
  });

  stop(): void {
    this.asks.stop();
    this.mirror.stop(), this.cloudRuns.stop();
    this.pushes.stop();
    this.unwatchMcp?.();
    this.unwatchMcp = null;
    this.connections.stop();
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    if (this.rowsTimer) clearInterval(this.rowsTimer);
    this.rowsTimer = null;
    this.client?.close();
    this.client = null;
  }

  candidates(): CloudCandidate[] {
    return cloudCandidates(this.dir);
  }

  /** "Also in my cloud" after approval: sign in for the cloud where needed, then push. */
  async addToCloud(ids: string[]): Promise<{ stored: string[]; refused: { id: string; reason: string }[]; queued?: string }> {
    if (!this.client?.role) throw new Error('Your cloud host is not connected.');
    await checkCloudMcpAddresses(undefined, this.dir);
    const left = splitLeftOut(this.candidates(), ids);
    const { pushIds } = await routeConnectorKeys(this.dir, this.mac, this.candidates(), left.rest); // connector keys go to Sprites
    await this.mcp.prepare(pushIds);
    const result = await this.pushes.add(pushIds);
    this.changed();
    return { stored: result.stored, refused: [...left.refused, ...result.refused], ...(result.queued ? { queued: result.queued } : {}) };
  }

  pushedState = (): Pushed => this.pushes.pushed();

  /** Approve your cloud host: refused unless the key comparison matched. */
  async approve(ids: string[], cloudOnly: string[] = []): Promise<{ ok: boolean; message: string }> {
    const view = this.status().view;
    if (view.kind !== 'approve' || !this.client) return { ok: false, message: 'Approve is off: the cloud host key did not match, or the session is not open.' };
    const state = readMacCloudState(this.dir);
    // §23: MCP servers go with the approval unless marked This Mac only.
    // §28: and so do the connected tokens, before `sharedConnectionIds` would list them for an approved host.
    const left = splitLeftOut(this.candidates(), [...new Set([...ids, ...cloudMcpServers(this.dir).filter((s) => !mcpLeftOutReason(s)).map((s) => mcpItemId(s.id)), ...connectionIdsAtApproval(this.dir)])]);
    let [pushIds, connectorNote, local] = [left.rest, '', [] as string[]]; // on Sprites an Anthropic or OpenAI key goes to a Connector, never the vault (§21.23)
    try {
      local = await checkCloudMcpAddresses(undefined, this.dir); // M1: a server private to this Mac is no candidate
      ({ pushIds, note: connectorNote } = await routeConnectorKeys(this.dir, this.mac, this.candidates(), left.rest));
      this.pushes.mark(cloudOnly.filter((id) => pushIds.includes(id)));
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    const refs = this.pushes.refs(pushIds, {});
    const result = await approveCloudHost(this.client, {
      ownerSecret: state.ownerSecret!,
      items: { refs },
      onCommitted: (entry) => (recordOwnerCommit(entry, Date.now(), this.dir), ackMcpNotice(this.dir), this.connections.approved()), // the sheet said what is shared: no notice after it
    });
    if (!result.ok) {
      this.error = result.message;
      this.changed();
      return { ok: false, message: result.message };
    }
    await this.pushes.approved(refs, result.stored);
    updateMacCloudState((s) => ({ ...s, approvedAt: Date.now() }), this.dir), void this.rows(); // polling starts here: the mirror keeps up, a connector key's revokes
    this.changed(); // approved: `deploy` goes on now, not after the sign-ins
    const signedIn = await this.mcp.signInAll(pushIds); // one browser round trip after another; each can be skipped
    const sent = result.stored.length + signedIn;
    return { ok: true, message: `Approved. ${sent} item${sent === 1 ? '' : 's'} sent to your cloud host.${connectorNote}${left.note}${this.pushes.note(local)}` };
  }

  /** Where: Cloud (§9.4). The cloud host owns the create; a lost answer is retried by the outbox under the same opId. */
  async createWorkspace(spec: CloudWorkspaceSpec, opts: { prompt?: string; autonomy?: CloudWorkspaceSpec['autonomy']; planMode?: boolean; askedBy?: CloudWorkspaceSpec['askedBy']; lead?: string } = {}): Promise<{ ok: true; workspaceId: string; note?: string } | { ok: false; reason: string }> {
    if (!this.client?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
    if (this.client.hold) return { ok: false, reason: 'Your cloud host is waiting for one of your devices.' };
    if (opts.planMode && (this.client.features?.journal ?? 0) < 2) return { ok: false, reason: 'Update Sideboard on this device and your cloud host to create in Plan mode.' }; // an older one drops it and acts
    const done = await createCloudWorkspace(this.client, { ...spec, askedBy: opts.askedBy ?? 'unknown', ...(opts.autonomy ? { autonomy: opts.autonomy } : {}), ...(opts.lead ? { lead: `mac:${this.client.device.publicKey}/${opts.lead}` } : {}) }); // the Lead its chats wake
    if (done.view === 'applied' && done.workspaceId) {
      const limit = await limitNewWorkspaces(this.dir, this.mac, done.machineId); // its spend limit before its first turn: the host cannot set one (§21.9)
      const note = [limit, await githubGapNote(this.client, spec.repo)].filter(Boolean).join(' '); // said before the agent finds out
      if (opts.prompt) await workspaceOp(this.client, done.workspaceId, 'send', { chatId: 'main', text: opts.prompt, title: spec.title, askedBy: opts.askedBy ?? 'unknown', ...(opts.planMode ? { planMode: true } : {}) }); // the first send, through the outbox
      return { ok: true, workspaceId: done.workspaceId, ...(note ? { note } : {}) };
    }
    return { ok: false, reason: done.reason ?? (done.view === 'queued' ? 'Queued; it goes when your cloud host answers.' : 'Refused') };
  }

  /**
   * The person confirms pushed keys are separate keys used only in the cloud
   * (§2.5 condition 1). Each goes up again as a new version carrying that
   * confirmation; until then preview withholds it from every launch, which is
   * where keys S1 pushed stay (S1 marked them all cloud-only without asking).
   * Through the same serialized, settled path as every push (S3).
   */
  async confirmCloudOnly(ids: string[]): Promise<string[]> {
    if (!this.client?.role || this.client.hold) return [];
    const chosen = ids.filter((id) => id in this.pushedState() && !id.startsWith('mcp:') && !isConnectionItem(id));
    if (chosen.length === 0) return [];
    this.pushes.mark(chosen, true);
    return this.pushes.confirm(chosen);
  }

  /** Versioned sync of pushed items, then (on Sprites) a connector rotation for each key whose value changed here. */
  syncSecrets = async (): Promise<string[]> => {
    const stored = await this.pushes.sync();
    await rotateChangedConnectors(this.dir, this.mac, this.candidates()).catch((err: unknown) => void ((this.error = `A key's Sprites Connector was not updated: ${String((err as Error)?.message ?? err)}`), this.changed()));
    return stored;
  };
  private get mac(): SpritesMacDeps { return this.opts.spritesMac ?? defaultSpritesMacDeps(); } // prettier-ignore

  /** The owner signs a phone onto the client list (§2.3). The phone gets the host key and the bootstrap anchor. */
  async enrollPhone(publicKey: string, label: string): Promise<{ deviceId: string; hostKey: string; bootstrapKey: string; label: string }> {
    const state = readMacCloudState(this.dir);
    if (!this.client || !state.ownerBound) throw new Error('This Mac is not the owner of an approved cloud host.');
    if (!this.client.role) await resumeSession(this.client);
    await addClient(this.client, publicKey, label);
    const bootstrapKey = this.client.state.bootstrapKey;
    if (!bootstrapKey) throw new Error('This Mac has no bootstrap anchor for its cloud host.');
    return { deviceId: state.relay!.deviceId, hostKey: this.client.hostKey ?? this.client.state.pinnedHostKey!, bootstrapKey, label };
  }

  /** Secrets this Mac pushed, with the state of any revoke it signed. Names only. */
  cloudSecrets(): { id: string; key: string; project: string; version: number; revoke: RevokeState | null; cloudOnly: boolean }[] {
    const pushed = (readMacCloudState(this.dir).stack?.pushed ?? {}) as Pushed;
    const local = new Map(this.candidates().map((c) => [c.id, c]));
    return Object.keys(pushed)
      .map((id) => {
        const { key, project } = local.get(id) ?? pushedItemName(id); // still listed, and revocable, after the local copy is deleted
        const version = pushed[id]!.version;
        const signed = this.client?.state.log.some((e) => e.kind === 'revoke-secret' && (e.target as { secret: string }).secret === id && (e.target as { version: number }).version >= version); // an older version's is over
        return { id, key, project, version, revoke: signed ? this.revokeState(id, version) : null, cloudOnly: pushed[id]!.cloudOnly === true };
      })
      .filter((r) => !(pushed[r.id]!.unshared && (r.revoke === 'revoked-on-host' || r.revoke === 'not-recorded'))) // gone: taken back here, or removed on the phone (§23)
      .concat(connectorSecretRows(this.dir).map((r) => ({ ...r, revoke: null, cloudOnly: true }))); // connector keys, each revocable (§21.23)
  }

  /** The client list as this Mac's log says (Settings → Remote → Cloud). */
  clients(): { publicKey: string; label: string; owner: boolean; removed: boolean }[] {
    const c = this.client;
    if (!c?.state.bootstrapKey) return [];
    const host = c.hostKey ?? c.state.pinnedHostKey ?? '';
    const st = computeLogState(c.state.log, { host, bootstrapKeys: new Set([c.state.bootstrapKey]), applied: new Set(c.state.applied) });
    return Object.entries(st.labels).map(([publicKey, label]) => ({ publicKey, label, owner: publicKey === st.owner, removed: st.removed.includes(publicKey) }));
  }

  /** Remove a lost phone: the owner signs the removal; the host cuts its live session at once. */
  async removeClient(publicKey: string): Promise<void> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    if (!this.client.role) await resumeSession(this.client).catch(() => undefined);
    await removeClient(this.client, publicKey);
    this.changed();
  }

  /** Revoke one pushed secret version. The answer is one of the three states, never merged (§2.7). */
  async revoke(secret: string, version: number): Promise<RevokeState> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    if (!this.client.attached) await this.client.reattach().catch(() => undefined);
    this.mcp.removedByPerson(secret); // marked first, so no push goes in between
    this.connections.removedByPerson(secret);
    const result = await revokeSecret(this.client, secret, version, { hostTimeoutMs: 3000 });
    const connection = connectionOfItem(secret); // a connector key: the host withholds it now; its connection goes here (§21.23)
    if (connection) await deleteConnectorKey(this.dir, this.mac, connection);
    this.changed();
    return result.state;
  }

  /** The current state of a revoke this Mac signed, for the Settings row (and after a reconnect). */
  revokeState(secret: string, version: number): RevokeState {
    const c = this.client;
    const entry = c?.state.log.find((e) => e.kind === 'revoke-secret' && e.device === c.device.publicKey && (e.target as { secret: string; version: number }).secret === secret && (e.target as { version: number }).version === version);
    return c && entry ? revokeState(c.state, entry.id) : 'not-recorded';
  }

  /** Lock my cloud: the relay half never waits on a host handshake; timed from this call. */
  async lockMyCloud(): Promise<MacCloudStatus['lock']> {
    if (!this.client) throw new Error('No cloud host on this Mac.');
    const startedAt = Date.now();
    if (!this.client.isOpen()) await this.client.connect().catch(() => undefined);
    const result = await lockCloud(this.client, { startedAt }).finally(() => this.cloudRuns.hostGone());
    // This Mac ends the Sprites credentials itself (Fly login: root, Connectors, running workspaces), so its outcome
    // replaces the phone's "when your Mac next connects" line. A failure is kept for the next Lock to retry.
    this.lock = { ...result, text: lockResultText(result).filter((l) => l !== SPRITES_MAC_HALF_TEXT) };
    this.changed();
    const sprites = await lockSpritesText(this.dir, this.opts.spritesMac);
    if (sprites) {
      this.lock = { ...this.lock, sprites, text: [...this.lock.text, sprites] };
      this.changed();
    }
    return this.lock;
  }
}
