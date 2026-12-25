import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { opFingerprint } from '../op-envelope.js';
import type { AgentSpawner } from './agent-spawner.js';
import { archiveRead } from './archive-freeze.js';
import { cloneArgv, needsClone } from './checkout.js';
import { CloudChats } from './cloud-chats.js';
import { waitForGithubTrust } from './github-ca.js';
import type { CloudHarnessId } from '../harnesses.js';
import type { HarnessCommand } from './harness-launch.js';
import { fetchLaunchEnv, openControl, postAudit, type ControlChannel, type HostTarget } from './host-link.js';
import { newId, WorkspaceStore, type Chat, type WsReceipt } from './workspace-store.js';
import { STACK_PROTOCOL, type HostToWorkspace, type SignedLease, type WorkspaceBoot, type WorkspaceEvent } from './wire.js';

/**
 * The single-workspace host (docs/system/self-hosted-cloud.md §1, §7, §18):
 * one per workspace machine, as uid `sideboard`. It owns this workspace's
 * ownership, turns and receipts, runs its chats on core's thread runner
 * (cloud-chats.ts, §26.1), and starts the harness as uid `agent` with env
 * fetched from the cloud host **per launch**, kept only in that process tree's
 * memory (§6.3).
 *
 * It dials out to 8791 (pinned key first), sends `hello` with its source
 * generations, catches the cloud host up on events it never journaled, then
 * `ready`. The cloud host forwards operations addressed `workspace:<id>`;
 * this host is their only owner, so each is decided here, one at a time, with
 * its receipt in the same commit (§18.3, §18.4).
 */

export type { HarnessCommand };
export { DirectSpawner, type AgentProcess, type AgentSpawner } from './agent-spawner.js';

/** A send to an idle chat is answered once its turn starts, or after this long. */
const TURN_START_WAIT_MS = 10_000;

/** A turn from its start on the runner to its end. */
type TurnSlot = { turnId: string; launchId: string | null };

export type WorkspaceHostOptions = {
  boot: WorkspaceBoot;
  target: HostTarget;
  machineToken: string;
  storeDir: string;
  checkoutDir: string;
  spawner: AgentSpawner;
  /** What root found at the taint marker at this boot (§7). */
  taintMarker: 'present' | 'absent' | 'unreadable';
  release: string;
  /** The lease goes where the root watchdog reads it; this process cannot forge one (it is signed). */
  writeLease?: (lease: SignedLease) => void;
  harness?: HarnessCommand;
  /** Tests: the harnesses that may run here; the shipped ones when unset (harnesses.ts). */
  enabledHarnesses?: ReadonlySet<CloudHarnessId>;
  /** Base env for agent processes (PATH, HOME); never a credential. */
  baseEnv?: Record<string, string>;
  idleReportMs?: number;
  /** S4: where the egress proxy writes its CA bundle and git config; unset where nothing intercepts GitHub. */
  githubTrustDir?: string;
  /** Where repos are cloned from (tests point it at local bare repos). */
  gitBase?: string;
  now?: () => number;
  log?: (line: string) => void;
};

export class WorkspaceHost {
  readonly store: WorkspaceStore;
  private readonly chats: CloudChats;
  private channel: ControlChannel | null = null;
  private stopped = false;
  private readonly running = new Map<string, TurnSlot>();
  private readonly killedTurns = new Set<string>();
  /** Operations, and the runner calls they make, happen in the order they arrived. */
  private opChain: Promise<void> = Promise.resolve();
  private resumed = false;
  private readonly starting = new Map<string, () => void>();
  /** Set by archive's freeze, and at boot when the volume holds a frozen copy. */
  private archiving = false;
  private idleSince: number | null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly now: () => number;
  private readonly say: (line: string) => void;
  connected = false;
  lastLease: SignedLease | null = null;

  constructor(readonly opts: WorkspaceHostOptions) {
    this.now = opts.now ?? Date.now;
    this.say = opts.log ?? (() => {});
    this.store = new WorkspaceStore(opts.storeDir, opts.boot.workspaceId, this.now);
    this.archiving = this.store.frozen() !== null;
    this.chats = new CloudChats({
      dir: opts.storeDir,
      spawn: {
        boot: opts.boot,
        checkoutDir: opts.checkoutDir,
        spawner: opts.spawner,
        baseEnv: opts.baseEnv ?? {},
        enabled: opts.enabledHarnesses,
        // Read at each launch: tests replace it on a running host.
        get harness() {
          return opts.harness;
        },
        checkoutReady: async () => void (await this.checkoutReady),
        githubTrust: () => waitForGithubTrust(opts.githubTrustDir, this.say),
        launchEnv: (chatId) => {
          // Archive froze this workspace: nothing more starts here.
          if (this.archiving) return Promise.reject(new Error('archiving'));
          return fetchLaunchEnv(opts.target, opts.machineToken, { workspaceId: opts.boot.workspaceId, chatId, harness: opts.boot.harness });
        },
        launched: (chatId, launchId) => {
          const slot = this.running.get(chatId);
          if (slot) slot.launchId = launchId;
        },
        launchEnded: (launchId) => this.send({ type: 'launch-ended', launchId }),
        dead: () => this.stopped,
      },
      onTurnStarted: (chatId, prompt) => this.onTurnStarted(chatId, prompt),
      onTurnFinished: (chatId, exitCode, wasStopped) => this.onTurnFinished(chatId, exitCode, wasStopped),
    });
    this.store.messages = (chatId) => this.chats.messages(chatId);
    this.chats.recover();
    this.idleSince = this.now();
  }

  start(): void {
    void this.connectLoop();
    this.idleTimer = setInterval(() => this.reportIdle(), this.opts.idleReportMs ?? 30_000);
    this.idleTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.channel?.close();
    await this.opts.spawner.killAll();
  }

  private async connectLoop(): Promise<void> {
    let delay = 500;
    while (!this.stopped) {
      try {
        const ch = await openControl(this.opts.target, this.opts.machineToken);
        if (this.stopped) {
          ch.close();
          return;
        }
        this.channel = ch;
        delay = 500;
        await new Promise<void>((resolve) => {
          ch.onClose(() => {
            this.connected = false;
            this.channel = null;
            resolve();
          });
          // A closing socket still delivers what was in flight; a stopped host acts on none of it.
          ch.onMessage((msg) => void (this.stopped || this.onHost(msg)));
          ch.send({
            type: 'hello',
            workspaceId: this.opts.boot.workspaceId,
            stackProtocol: STACK_PROTOCOL,
            release: this.opts.release,
            generations: this.store.generations(),
            taintMarker: this.opts.taintMarker,
          });
        });
      } catch (err) {
        this.say(`control channel: ${(err as Error).message}`);
      }
      if (this.stopped) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 10_000);
    }
  }

  private send(msg: Parameters<ControlChannel['send']>[0]): void {
    this.channel?.send(msg);
  }

  private forward(events: WorkspaceEvent[]): void {
    if (events.length > 0) this.send({ type: 'events', events });
  }

  private onHost(msg: HostToWorkspace): void {
    switch (msg.type) {
      case 'welcome': {
        // Catch the cloud host up on anything it never journaled, in each generation still kept (§18.2).
        for (const g of this.store.generations()) {
          const journaled = msg.journaled.find((j) => j.wgen === g.wgen)?.lastSeq ?? 0;
          if (journaled < g.lastSeq) this.forward(this.store.eventsAfter(g.wgen, journaled));
          else this.store.journaled(g.wgen, journaled);
        }
        this.connected = true;
        this.send({ type: 'ready' });
        this.reportIdle();
        this.checkoutReady ??= this.ensureCheckout();
        if (!this.resumed && !this.archiving) {
          this.resumed = true;
          this.inOrder(() => this.resume());
        }
        return;
      }
      case 'replay':
        this.forward(this.store.eventsAfter(msg.wgen, msg.afterSeq));
        return;
      case 'lease':
        this.lastLease = msg.lease;
        this.opts.writeLease?.(msg.lease);
        return;
      case 'op':
        this.inOrder(() => this.onOp(msg.op));
        return;
      case 'op-status':
        this.send({
          type: 'op-status',
          id: msg.id,
          results: msg.ops.map((q) => {
            const r = this.store.receipt(q.opId);
            return r ? { opId: q.opId, owner: q.owner, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) } : { opId: q.opId, owner: q.owner, state: 'none' };
          }),
        });
        return;
      case 'kill-launches':
        void this.killLaunches(msg.reason);
        return;
      case 'read':
        this.onRead(msg);
        return;
      default:
        return;
    }
  }

  private onRead(msg: Extract<HostToWorkspace, { type: 'read' }>): void {
    const chat = msg.chatId ? this.store.chat(msg.chatId) : null;
    if (msg.what === 'row') {
      this.send({ type: 'reply', id: msg.id, body: { chats: this.store.allChats().map((c) => this.row(c)), asks: this.store.allAsks() } });
    } else if (msg.what === 'transcript' && chat) {
      this.send({ type: 'reply', id: msg.id, body: this.chats.page(chat.chatId, msg.before) as unknown as Record<string, unknown> });
    } else if (msg.what === 'freeze' || msg.what === 'archive-page') {
      void archiveRead({ store: this.store, startArchiving: () => this.startArchiving(), runningTurns: () => this.running.size }, msg).then((body) => this.send({ type: 'reply', id: msg.id, body }));
    } else {
      this.send({ type: 'reply', id: msg.id, body: { error: 'not found' } });
    }
  }

  private row(c: Chat): Record<string, unknown> {
    const last = c.turns[c.turns.length - 1];
    const parked = c.queue.length > 0 && !this.running.has(c.chatId) && this.chats.parked(c.chatId);
    return { chatId: c.chatId, title: c.title, ...(c.autoTitle ? { autoTitle: true } : {}), state: c.state, owner: c.owner, turn: last ? { turnId: last.turnId, state: last.state } : null, queued: c.queue.length, ...(parked ? { parked: true } : {}) };
  }

  private inOrder(fn: () => Promise<void> | void): void {
    this.opChain = this.opChain.then(fn).catch((err) => this.say(`operation: ${(err as Error).message}`));
  }

  /** At the first welcome: queued messages start again, including one committed but not yet queued when the machine stopped. */
  private async resume(): Promise<void> {
    this.chats.resume();
    for (const chat of this.store.allChats()) {
      if (chat.state !== 'open') continue;
      const queued = this.chats.queued(chat.chatId);
      for (const item of chat.queue) {
        const i = queued.indexOf(item.text);
        if (i >= 0) queued.splice(i, 1);
        else await this.chats.send(chat.chatId, chat.title, item.text);
      }
    }
  }

  /** Every operation is decided here, its receipt committed with its effect (§18.3). */
  private async onOp(op: Record<string, unknown>): Promise<void> {
    const opId = String(op.opId ?? '');
    const kind = String(op.kind ?? '');
    const fp = String(op.fp ?? '');
    const reply = (r: WsReceipt) => this.send({ type: 'op-result', opId: r.opId, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) });
    const prior = this.store.receipt(opId);
    if (prior) {
      reply(prior.fp === fp ? prior : { ...prior, state: 'refused', outcome: { reason: 'opId-reused' } });
      return;
    }
    const owner = `workspace:${this.opts.boot.workspaceId}`;
    if (op.target !== owner || opFingerprint({ kind, target: owner, principal: String(op.principal ?? ""), payload: op.payload }) !== fp) {
      reply({ opId, fp, owner, state: 'refused', outcome: { reason: 'not this workspace’s operation' }, at: this.now() });
      return;
    }
    const p = (op.payload ?? {}) as Record<string, unknown>;
    const chatId = typeof p.chatId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.chatId) ? p.chatId : null;
    const receipt = (state: WsReceipt['state'], outcome: Record<string, unknown>): WsReceipt => ({ opId, fp, owner, state, outcome, at: this.now() });
    let after: (() => void | Promise<void>) | null = null;
    const events = this.store.commit(() => {
      // Archive froze this workspace (archive-freeze.ts): nothing more happens here, but Stop always answers.
      if (this.archiving && kind !== 'stop') return { events: [], receipt: receipt('refused', { reason: 'archiving' }) };
      if (!chatId) return { events: [], receipt: receipt('refused', { reason: 'no chat' }) };
      let chat = this.store.chat(chatId);
      switch (kind) {
        case 'send': {
          const text = typeof p.text === 'string' ? p.text.slice(0, 100_000) : '';
          if (!text) return { events: [], receipt: receipt('refused', { reason: 'empty' }) };
          const created = !chat;
          chat ??= { chatId, title: typeof p.title === 'string' ? p.title.slice(0, 200) : text.slice(0, 60), ...(typeof p.title === 'string' ? {} : { autoTitle: true }), state: 'open', owner: null, turns: [], queue: [], createdAt: this.now() };
          if (chat.state === 'archived') return { events: [], receipt: receipt('refused', { reason: 'archived' }) };
          const busy = this.running.has(chatId) || chat.queue.length > 0;
          chat.queue.push({ opId, text, at: this.now() });
          this.store.upsertChat(chat);
          this.idleSince = null;
          const { title } = chat;
          after = busy ? () => this.chats.send(chatId, title, text) : () => this.sendAndStart(chatId, title, text);
          return {
            events: [...(created ? ([['row', this.row(chat)]] as [WorkspaceEvent['kind'], Record<string, unknown>][]) : []), ['send', { chatId, opId, queued: busy }]],
            receipt: receipt('applied', { queued: busy }),
          };
        }
        case 'stop': {
          const current = this.running.get(chatId ?? '');
          if (!chat || !current || current.turnId !== p.turnId) {
            // A delayed Stop never stops a newer turn (§18.4).
            return { events: [], receipt: receipt('applied', { noop: 'already finished' }) };
          }
          const dropped = p.dropQueue === true ? chat.queue.splice(0) : [];
          this.store.upsertChat(chat);
          // The Mac's Stop: a turn still fetching its launch env never spawns, and the queue waits unless dropped.
          after = () => this.chats.stop(chatId, { clearQueue: p.dropQueue === true });
          return { events: [['turn', { chatId, turnId: current.turnId, state: 'stopping', dropped: dropped.length }]], receipt: receipt('applied', { stopped: current.turnId, dropped: dropped.map((d) => d.opId) }) };
        }
        case 'archive': {
          if (!chat) return { events: [], receipt: receipt('refused', { reason: 'no such chat' }) };
          if (chat.state === 'archived') return { events: [], receipt: receipt('applied', { already: true }) };
          chat.state = 'archived';
          const dropped = chat.queue.splice(0);
          this.store.upsertChat(chat);
          after = () => this.chats.archive(chatId);
          return { events: [['archived', { chatId, dropped: dropped.map((d) => d.opId) }]], receipt: receipt('applied', { dropped: dropped.map((d) => d.opId) }) };
        }
        case 'answer': {
          // §18.4: the first valid answer commits, with its receipt; a later one gets what was recorded.
          const ask = this.store.ask(typeof p.askId === 'string' ? p.askId : '');
          if (!ask || ask.chatId !== chatId) return { events: [], receipt: receipt('refused', { reason: 'no such question' }) };
          if (ask.state === 'answered') return { events: [], receipt: receipt('refused', { reason: 'already answered', by: ask.by ?? null, answer: ask.answer ?? null, at: ask.answeredAt ?? null }) };
          const answer = typeof p.answer === 'string' ? p.answer.slice(0, 2000) : '';
          if (!answer || (ask.options.length > 0 && !ask.options.includes(answer))) return { events: [], receipt: receipt('refused', { reason: 'not one of the choices' }) };
          const by = String(op.principal ?? '').slice(0, 100);
          this.store.putAsk({ ...ask, state: 'answered', answer, by, answeredAt: this.now() });
          return { events: [['ask-resolved', { chatId, askId: ask.askId, by, answer: answer.slice(0, 200) }]], receipt: receipt('applied', { askId: ask.askId, answer }) };
        }
        case 'adopt': {
          if (!chat) return { events: [], receipt: receipt('refused', { reason: 'no such chat' }) };
          const expected = typeof p.expectedOwner === 'string' ? p.expectedOwner : null;
          if (chat.owner !== expected) return { events: [], receipt: receipt('refused', { reason: 'owner changed', owner: chat.owner }) };
          chat.owner = typeof p.owner === 'string' ? p.owner.slice(0, 200) : null;
          this.store.upsertChat(chat);
          return { events: [['owner', { chatId, owner: chat.owner }]], receipt: receipt('applied', { owner: chat.owner }) };
        }
        default:
          return { events: [], receipt: receipt('refused', { reason: `unknown operation kind: ${kind}` }) };
      }
    });
    this.forward(events);
    // The receipt is committed. The answer follows the effect, so a sender that has it finds the turn there.
    await (after as (() => void | Promise<void>) | null)?.();
    reply(this.store.receipt(opId)!);
  }

  /** Send to an idle chat and wait for its turn to exist. */
  private async sendAndStart(chatId: string, title: string, text: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const started = new Promise<void>((resolve) => {
      this.starting.set(chatId, resolve);
      timer = setTimeout(resolve, TURN_START_WAIT_MS);
    });
    try {
      await this.chats.send(chatId, title, text);
      if (!this.running.has(chatId)) await started;
    } finally {
      clearTimeout(timer);
      this.starting.delete(chatId);
    }
  }

  private onTurnStarted(chatId: string, prompt: string): void {
    const turnId = newId('t_');
    this.running.set(chatId, { turnId, launchId: null });
    this.idleSince = null;
    this.forward(
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        chat.turns.push({ turnId, state: 'running', startedAt: this.now() });
        // The send this turn answers; a continue the runner queued itself answers none.
        const at = chat.queue.findIndex((q) => q.text === prompt);
        const sent = at >= 0 ? chat.queue.splice(at, 1)[0] : undefined;
        this.store.upsertChat(chat);
        return { events: [['turn', { chatId, turnId, state: 'running', ...(sent ? { sendOpId: sent.opId } : {}) }]] };
      }),
    );
    this.starting.get(chatId)?.();
  }

  private onTurnFinished(chatId: string, exitCode: number | null, wasStopped: boolean): void {
    const slot = this.running.get(chatId);
    if (!slot) return;
    this.running.delete(chatId);
    const killed = this.killedTurns.delete(slot.turnId);
    const state = killed ? 'killed' : wasStopped || exitCode === null ? 'stopped' : exitCode === 0 ? 'done' : 'failed';
    this.forward(
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        const t = chat.turns.find((x) => x.turnId === slot.turnId);
        if (t) Object.assign(t, { state, endedAt: this.now(), exitCode, ...(slot.launchId ? { launchId: slot.launchId } : {}) });
        this.store.upsertChat(chat);
        return { events: [['turn', { chatId, turnId: slot.turnId, state }]] };
      }),
    );
    if (this.running.size === 0 && !this.waitingToStart()) this.idleSince = this.now();
  }

  private startArchiving(): void {
    this.archiving = true;
    for (const chat of this.store.allChats()) this.chats.stop(chat.chatId, { clearQueue: false });
  }

  /**
   * A question for the person, raised by this workspace (the harness's ask
   * reaches it through S3's tools; tests and the host's own setup raise one
   * directly). Its header goes to every device through the journal; the
   * answer is an `answer` operation decided here (§18.4).
   */
  raiseAsk(chatId: string, header: string, options: string[] = []): string {
    const askId = newId('q_');
    const ask = { askId, chatId, header: header.slice(0, 200), options: options.slice(0, 8).map((o) => o.slice(0, 60)), state: 'open' as const, at: this.now() };
    this.forward(
      this.store.commit(() => {
        this.store.putAsk(ask);
        return { events: [['ask', { chatId, askId, header: ask.header, options: ask.options }]] };
      }),
    );
    return askId;
  }

  /** Resolves once the checkout exists (cloned at the volume's first boot); turns wait on it. */
  checkoutReady: Promise<void> | null = null;

  private async ensureCheckout(): Promise<void> {
    const { boot, checkoutDir } = this.opts;
    if (!boot.repo || !needsClone(checkoutDir)) return;
    let launchId: string | null = null;
    let outcome = 'failed';
    try {
      const launch = await fetchLaunchEnv(this.opts.target, this.opts.machineToken, { workspaceId: boot.workspaceId, chatId: 'setup', harness: 'setup' });
      launchId = launch.launchId;
      const proc = this.opts.spawner.spawn({
        argv: cloneArgv({ repo: boot.repo, branch: boot.branch, checkoutDir, ...(this.opts.gitBase ? { gitBase: this.opts.gitBase } : {}) }),
        env: { ...(this.opts.baseEnv ?? {}), ...launch.env, ...(await waitForGithubTrust(this.opts.githubTrustDir, this.say)), GIT_TERMINAL_PROMPT: '0' },
        // Not the store (0700 sideboard): the agent clones from the volume's root.
        cwd: dirname(checkoutDir),
      });
      createInterface({ input: proc.stderr }).on('line', (line) => this.noteSetup(line));
      proc.stdout.resume();
      outcome = (await proc.exit) === 0 ? 'cloned' : 'failed';
    } catch (err) {
      this.noteSetup(`Could not clone: ${(err as Error).message}`);
    } finally {
      if (launchId) this.send({ type: 'launch-ended', launchId });
    }
    if (this.stopped) return;
    this.forward(this.store.commit(() => ({ events: [['row', { setup: outcome, repo: boot.repo, branch: boot.branch || null }]] })));
  }

  /** The clone's own messages, kept on the volume beside the store. */
  private noteSetup(line: string): void {
    if (this.stopped) return;
    appendFileSync(join(this.opts.storeDir, 'setup.log'), `${new Date(this.now()).toISOString()} ${line.slice(0, 2000)}\n`, { mode: 0o600 });
  }

  /** Revoke reached this machine (§6.3): end every agent process now; running turns end `killed`, queues wait. */
  async killLaunches(reason: string): Promise<void> {
    for (const [chatId, slot] of this.running) {
      this.killedTurns.add(slot.turnId);
      this.chats.stop(chatId, { clearQueue: false, reason: `Ended by the cloud host (${reason})` });
    }
    await this.opts.spawner.killAll();
    void postAudit(this.opts.target, this.opts.machineToken, [{ event: 'launches-killed', data: { reason, turns: this.running.size } }]).catch(() => {});
  }

  private reportIdle(): void {
    this.send({ type: 'idle', turns: this.running.size, scripts: 0, terminals: 0, clients: 0, idleSinceMs: this.idleSince });
  }

  /** A queued message will start on its own: between turns this is not idle. */
  private waitingToStart(): boolean {
    return !this.archiving && this.store.allChats().some((c) => c.state === 'open' && c.queue.length > 0 && !this.running.has(c.chatId) && !this.chats.parked(c.chatId));
  }

  runningTurns(): number {
    return this.running.size;
  }
}

export function checkoutPath(work: string): string {
  return join(work, 'checkout');
}
