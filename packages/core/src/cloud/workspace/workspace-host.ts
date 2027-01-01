import { join } from 'node:path';
import { listedQuestion, type AnsweredDeps } from './answered.js';
import { AskDesk } from './ask-desk.js';
import { cloneCheckout } from './clone-checkout.js';
import { CloudChats, MOVED_NOTE } from './cloud-chats.js';
import type { CloudSpawnDeps } from './cloud-spawn.js';
import { DeviceTrust } from './device-trust.js';
import { waitForGithubTrust } from './github-ca.js';
import type { HarnessCommand } from './harness-launch.js';
import { noteSignIns } from './model-gate.js';
import { PromptRunTurns, runEnd, runReply, turnRun, type SendExtras } from './prompt-run.js';
import { runError } from './prompt-run-wire.js';
import { RunFolders, runSteps } from './run-folder.js';
import type { WorkspaceHostOptions } from './workspace-host-options.js';
import { handover, type Handover } from './handover.js';
import { fetchLaunchEnv, openControl, postAudit, type ControlChannel } from './host-link.js';
import { applyOp } from './workspace-ops.js';
import { answerRead, chatRow, receiptsFor } from './workspace-read.js';
import { WorkspaceRepo } from './workspace-repo.js';
import { newId, WorkspaceStore, type Chat } from './workspace-store.js';
import { WORKSPACE_PATHS, WORKSPACE_SPEAKS, type HostToWorkspace, type SignedLease, type WorkspaceEvent } from './wire.js';
import { setCodexAuthFile } from './codex-auth-file.js';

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

export type { HarnessCommand, WorkspaceHostOptions };
export { DirectSpawner, type AgentProcess, type AgentSpawner } from './agent-spawner.js';

/** A send to an idle chat is answered once its turn starts, or after this long. */
const TURN_START_WAIT_MS = 10_000;

/** A turn from its start on the runner to its end. `secrets`: what its launches were given, kept out of what is said of it. */
type TurnSlot = { turnId: string; launchId: string | null; secrets: string[] };

export class WorkspaceHost {
  readonly store: WorkspaceStore;
  private readonly chats: CloudChats;
  private readonly asks: AskDesk;
  private readonly runs: PromptRunTurns;
  private readonly folders: RunFolders;
  private readonly devices: DeviceTrust;
  private readonly handover: Handover;
  /** C5: setup, run-script sides and notes for the Mac. */
  readonly repo: WorkspaceRepo;
  /** The cloud host's boot, from its welcome: a signed answer is for this one. */
  private hostBoot: string | null = null;
  /** F2: null under a cloud host too old to carry an ask or its answer. */
  private hostAskLimit: number | null = null;
  private channel: ControlChannel | null = null;
  private stopped = false;
  private readonly running = new Map<string, TurnSlot>();
  private readonly killedTurns = new Set<string>();
  /** Operations, and the runner calls they make, happen in the order they arrived. */
  private opChain: Promise<void> = Promise.resolve();
  private resumed = false;
  /** The host's last kill order, while it runs: nothing new starts under it. */
  private killing: Promise<void> = Promise.resolve();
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
    this.devices = new DeviceTrust(opts.storeDir, opts.target.pin);
    this.runs = new PromptRunTurns(this.store);
    this.folders = new RunFolders({
      storeDir: opts.storeDir,
      ops: opts.runFolder,
      say: this.say,
      counted: (run) => this.runs.counted(run), posted: (run) => this.runs.posted(run), reply: (run) => this.runs.reply(run),
      working: () => this.running.size > 0 || this.repo.setup.running,
      busy: (on) => void (this.idleSince = on || this.running.size > 0 ? null : this.now()),
    });
    this.asks = new AskDesk({ store: this.store, trust: this.devices, workspaceId: opts.boot.workspaceId, hostKey: opts.target.pin, hostBoot: () => this.hostBoot, hostAskLimit: () => this.hostAskLimit, forward: (events) => this.forward(events), now: this.now, holdMs: opts.askHoldMs });
    const spawn: CloudSpawnDeps = {
      boot: opts.boot,
      checkoutDir: opts.checkoutDir,
      spawner: opts.spawner,
      baseEnv: opts.baseEnv ?? {},
      enabled: opts.enabledHarnesses,
      // Read at each launch: tests replace it on a running host.
      get harness() {
        return opts.harness;
      },
      checkoutReady: () => this.cloned().then(() => this.handover.in.require()),
      githubTrust: () => waitForGithubTrust(opts.githubTrustDir, this.say),
      launchEnv: (chatId) => {
        // Archive froze this workspace: nothing more starts here.
        if (this.archiving) return Promise.reject(new Error('archiving'));
        return fetchLaunchEnv(opts.target, opts.machineToken, { workspaceId: opts.boot.workspaceId, chatId, harness: opts.boot.harness });
      },
      launched: (chatId, launchId, secrets) => {
        const slot = this.running.get(chatId);
        if (!slot) return;
        slot.launchId = launchId;
        slot.secrets.push(...secrets);
      },
      launchEnded: (launchId) => this.send({ type: 'launch-ended', launchId }),
      signInRejected: (launchId) => this.send({ type: 'sign-in-rejected', launchId }),
      writeSignInFile: (auth, home) => this.signInFile(auth, home),
      noteSignIns: (hashes) => (opts.signInsFile ? noteSignIns(opts.signInsFile, hashes) : undefined),
      dead: () => this.stopped,
      ...runSteps({ folders: this.folders, runs: this.runs, repo: { reset: (...a) => this.repo.reset(...a) }, automation: opts.boot.promptAutomation, gitBase: opts.gitBase }),
      unattended: (chatId) => Boolean(this.runs.runOf(chatId)),
      setup: (chatId, stopped) => this.repo.setup.forTurn(chatId, stopped),
    };
    this.repo = new WorkspaceRepo({
      ...opts,
      baseEnv: spawn.baseEnv,
      store: this.store,
      placeEnvFiles: () => spawn.placeEnvFiles!,
      forward: (events) => this.forward(events),
      launchEnded: (launchId) => this.send({ type: 'launch-ended', launchId }),
      setupChanged: (running) => this.onSetupChanged(running),
      archiving: () => this.archiving,
      dead: () => this.stopped,
      now: this.now,
      say: this.say,
    });
    this.chats = new CloudChats({
      dir: opts.storeDir,
      desk: this.asks,
      // A `row` entry: every cloud host journals it, and an older reader ignores what it does not know.
      show: (chatId, shown) => (this.runs.shown(chatId), this.forward(this.store.commit(() => ({ events: [['row', { chatId, ...shown }]] })))),
      repo: this.repo,
      runs: this.runs,
      spawn,
      onTurnStarted: (chatId, prompt) => this.onTurnStarted(chatId, prompt),
      onTurnFinished: (chatId, exitCode, wasStopped) => this.onTurnFinished(chatId, exitCode, wasStopped),
    });
    this.store.messages = (chatId) => this.chats.messages(chatId);
    this.handover = handover({
      sessionsAt: () => this.folders.place(),
      ...{ ...opts, needed: opts.boot.handoff === true, baseEnv: spawn.baseEnv, argv: opts.handoffArgv, exportArgv: opts.handbackArgv, store: this.store, chats: this.chats, now: this.now, say: this.say },
      working: () => this.running.size > 0 || this.waitingToStart(),
      stopTurns: () => this.stopTurns(MOVED_NOTE),
      row: (chat) => this.row(chat),
      forward: (events) => this.forward(events),
      checkout: () => this.cloned(),
      applied: () => void this.repo.setup.ensure(),
      busy: (on) => void (this.idleSince = on || this.running.size > 0 ? null : this.now()),
      reply: (id, body) => this.send({ type: 'reply', id, body }),
    });
    this.chats.recover();
    this.asks.recover();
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
    this.repo.setup.abort();
    this.folders.abort();
    await this.chats.close();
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
            ...WORKSPACE_SPEAKS,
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

  /** One change of the sign-in file at a time, in the order asked: a push and a launch share its temporary file and link. */
  private signInWrites: Promise<void> = Promise.resolve();

  private signInFile(auth: string | null, home?: string): Promise<void> {
    const done = this.signInWrites.then(() => setCodexAuthFile({ spawner: this.opts.spawner, env: { ...this.opts.baseEnv, ...(home ? { HOME: home } : {}) }, credsDir: this.opts.credsDir ?? WORKSPACE_PATHS.creds }, auth));
    this.signInWrites = done.catch(() => {});
    return done;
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
        this.hostBoot = msg.boot;
        this.hostAskLimit = typeof msg.maxAskBytes === 'number' ? msg.maxAskBytes : null;
        this.opts.onConnections?.(msg.connections === true); // before anything of this connection runs
        this.connected = true;
        this.send({ type: 'ready' });
        this.reportIdle();
        if (!this.checkoutReady) {
          // A kill owed from before this connection comes first: it would take the clone with it.
          this.checkoutReady = this.killing.then(() => this.ensureCheckout());
          // C5: once the machine is built, before its first turn (a turn waits for it: cloud-spawn.ts).
          void this.checkoutReady.then(() => (this.archiving || !this.handover.in.done() ? undefined : this.repo.setup.ensure()));
        }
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
      // In order: a `prompt-run` behind the last part finds the files here.
      case 'run-files':
        this.inOrder(() => {
          const body = this.folders.receive(msg);
          if (body) this.send({ type: 'reply', id: msg.id, body });
        });
        return;
      case 'run-return':
        void this.folders.returnPart(msg.run, msg.part).then((body) => this.send({ type: 'reply', id: msg.id, body }));
        return;
      case 'handoff':
      case 'handback':
        return this.handover.receive(msg);
      case 'op-status':
        this.send({ type: 'op-status', id: msg.id, results: receiptsFor(this.store, msg.ops) });
        return;
      case 'devices':
        this.inOrder(() => this.devices.merge(msg.bootstrap, msg.entries));
        return;
      case 'sign-in-file':
        if (this.opts.boot.harness === 'codex' && (typeof msg.auth === 'string' || msg.auth === null)) void this.signInFile(msg.auth).catch((err: Error) => (msg.auth === null ? undefined : this.say(err.message)));
        return;
      case 'kill-launches': {
        const { id } = msg;
        this.killing = this.killLaunches(msg.reason).then(
          () => void (id && this.send({ type: 'launches-killed', id })),
          (err: Error) => this.say(`kill-launches: ${err.message}`), // unanswered: the host sends it again
        );
        return;
      }
      case 'read':
        this.onRead(msg);
        return;
      default:
        return;
    }
  }

  private onRead(msg: Extract<HostToWorkspace, { type: 'read' }>): void {
    answerRead(
      {
        store: this.store,
        chats: this.chats,
        asks: this.asks,
        running: this.running,
        setupRunning: () => this.repo.setup.running,
        startArchiving: () => this.startArchiving(),
        reply: (id, body) => this.send({ type: 'reply', id, body }),
      },
      msg,
    );
  }

  private row(c: Chat): Record<string, unknown> {
    return chatRow({ chats: this.chats, running: this.running }, c);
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
        else await this.chats.send(chat.chatId, chat.title, item.text, item.run);
      }
    }
  }

  /** Every operation is decided here (workspace-ops.ts). */
  private onOp(op: Record<string, unknown>): Promise<void> {
    return applyOp(
      {
        workspaceId: this.opts.boot.workspaceId,
        boot: this.opts.boot,
        store: this.store,
        chats: this.chats,
        asks: this.asks,
        running: this.running,
        archiving: () => this.archiving,
        busy: () => void (this.idleSince = null),
        now: this.now,
        send: (msg) => this.send(msg),
        forward: (events) => this.forward(events),
        row: (chat) => this.row(chat),
        answerDeps: this.answerDeps,
        sendAndStart: (chatId, title, text, extras) => this.sendAndStart(chatId, title, text, extras),
        runFiles: (run, digest) => this.folders.holds(run, digest),
        runSetupAgain: () => void this.repo.setup.runAgain(),
      },
      op,
    );
  }

  private get answerDeps(): AnsweredDeps {
    return { store: this.store, asks: this.asks, chats: this.chats, now: this.now, send: (chatId, title, text) => (this.running.has(chatId) ? this.chats.send(chatId, title, text) : this.sendAndStart(chatId, title, text)) };
  }

  /** Send to an idle chat and wait for its turn to exist. */
  private async sendAndStart(chatId: string, title: string, text: string, extras?: SendExtras): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const started = new Promise<void>((resolve) => {
      this.starting.set(chatId, resolve);
      timer = setTimeout(resolve, TURN_START_WAIT_MS);
    });
    try {
      await this.chats.send(chatId, title, text, extras);
      if (!this.running.has(chatId)) await started;
    } finally {
      clearTimeout(timer);
      this.starting.delete(chatId);
    }
  }

  private onTurnStarted(chatId: string, prompt: string): void {
    const turnId = newId('t_');
    this.running.set(chatId, { turnId, launchId: null, secrets: [] });
    this.idleSince = null;
    this.forward(
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        // The send this turn answers; a continue the runner queued itself answers none.
        const at = chat.queue.findIndex((q) => q.text === prompt);
        const sent = at >= 0 ? chat.queue.splice(at, 1)[0] : undefined;
        chat.turns.push({ turnId, state: 'running', startedAt: this.now(), ...(sent ? { sendOpId: sent.opId } : {}), ...turnRun(sent) });
        this.store.upsertChat(chat);
        return { events: [['turn', { chatId, turnId, state: 'running', planMode: this.chats.planMode(chatId), ...(sent ? { sendOpId: sent.opId } : {}) }]] };
      }),
    );
    this.starting.get(chatId)?.();
  }

  private onTurnFinished(chatId: string, exitCode: number | null, wasStopped: boolean): void {
    const slot = this.running.get(chatId);
    if (!slot) return;
    this.running.delete(chatId);
    this.asks.turnEnded(chatId);
    const killed = this.killedTurns.delete(slot.turnId);
    const state = killed ? 'killed' : wasStopped || exitCode === null ? 'stopped' : exitCode === 0 ? 'done' : 'failed';
    // Only a run's end carries why it failed: nobody is at its chat to read it.
    const error = state === 'failed' ? runError(this.chats.failure(chatId) ?? '', slot.secrets) : '';
    this.forward(
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        const t = chat.turns.find((x) => x.turnId === slot.turnId);
        if (t) Object.assign(t, { state, endedAt: this.now(), exitCode, ...(slot.launchId ? { launchId: slot.launchId } : {}) }, runReply(t, state, this.store.messages(chatId), error));
        this.store.upsertChat(chat);
        return { events: [['turn', { chatId, turnId: slot.turnId, state, planMode: this.chats.planMode(chatId), ...runEnd(t) }]] };
      }),
    );
    const run = this.store.chat(chatId)?.turns.find((x) => x.turnId === slot.turnId)?.run;
    if (run) this.folders.finish(run.id);
    if (this.running.size === 0 && !this.waitingToStart()) this.idleSince = this.now();
  }

  private onSetupChanged(running: boolean): void {
    this.idleSince = running || this.running.size > 0 ? null : this.now();
    this.reportIdle();
  }

  private startArchiving(): void {
    this.archiving = true;
    this.repo.setup.abort();
    this.stopTurns();
  }

  private stopTurns(reason?: string): void {
    for (const chat of this.store.allChats()) if (!reason || !this.chats.parked(chat.chatId)) this.chats.stop(chat.chatId, { clearQueue: false, ...(reason ? { reason } : {}) });
  }

  /** A question the host's own setup (or a test) raises; a turn's asks come through its tools (turn-tools.ts). */
  raiseAsk(chatId: string, header: string, options: string[] = []): string {
    return this.asks.raise(chatId, listedQuestion(header, options), { from: 'host', closes: 'answer' });
  }

  /** After any kill owed, and the clone. */
  private async cloned(): Promise<void> {
    await this.killing;
    await this.checkoutReady;
  }

  /** Resolves once the checkout exists (cloned at the volume's first boot); turns wait on it. */
  checkoutReady: Promise<void> | null = null;

  private async ensureCheckout(): Promise<void> {
    const { boot } = this.opts;
    const outcome = await cloneCheckout({ ...this.opts, now: this.now, say: this.say, stopped: () => this.stopped, launchEnded: (launchId) => this.send({ type: 'launch-ended', launchId }) });
    if (outcome) this.forward(this.store.commit(() => ({ events: [['row', { setup: outcome, repo: boot.repo, branch: boot.branch || null }]] })));
  }

  /** Revoke reached this machine (§6.3): end every agent process now; running turns end `killed`, queues wait. */
  async killLaunches(reason: string): Promise<void> {
    this.repo.setup.abort();
    this.folders.abort();
    for (const [chatId, slot] of this.running) {
      this.killedTurns.add(slot.turnId);
      this.chats.stop(chatId, { clearQueue: false, reason: `Ended by the cloud host (${reason})` });
    }
    await this.opts.spawner.killAll();
    // The kill takes a removal of the sign-in file with it, so it is removed here. Each launch writes it again.
    if (this.opts.boot.harness === 'codex') await this.signInFile(null).catch((err: Error) => this.say(err.message));
    void postAudit(this.opts.target, this.opts.machineToken, [{ event: 'launches-killed', data: { reason, turns: this.running.size } }]).catch(() => {});
  }

  private reportIdle(): void {
    const setup = this.repo.setup.running;
    this.send({ type: 'idle', turns: this.running.size, scripts: setup ? 1 : 0, terminals: 0, clients: 0, idleSinceMs: setup ? null : this.idleSince });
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
