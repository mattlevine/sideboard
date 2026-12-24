import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { opFingerprint } from '../op-envelope.js';
import { HARNESS_COMMANDS, harnessEnv, type HarnessCommand } from './harness-launch.js';
import { harnessMcp } from './harness-mcp.js';
import { cloneArgv, needsClone } from './checkout.js';
import { githubTrustEnv } from './github-ca.js';
import { fetchLaunchEnv, openControl, postAudit, type ControlChannel, type HostTarget } from './host-link.js';
import { archiveRead } from './archive-freeze.js';
import { newId, WorkspaceStore, type Chat, type WsReceipt } from './workspace-store.js';
import { STACK_PROTOCOL, type HostToWorkspace, type SignedLease, type WorkspaceBoot, type WorkspaceEvent } from './wire.js';

/**
 * The single-workspace host (docs/system/self-hosted-cloud.md §1, §7, §18):
 * one per workspace machine, as uid `sideboard`. It owns this workspace's
 * chats, turns, receipts and transcripts on the volume, and runs the harness
 * as uid `agent` with env fetched from the cloud host **per launch**, kept
 * only in that process tree's memory (§6.3).
 *
 * It dials out to 8791 (pinned key first), sends `hello` with its source
 * generations, catches the cloud host up on events it never journaled, then
 * `ready`. The cloud host forwards operations addressed `workspace:<id>`;
 * this host is their only owner, so each is decided here, under the chat
 * lock, with its receipt in the same commit (§18.3, §18.4).
 */

export type { HarnessCommand };

export type AgentProcess = { stdout: Readable; stderr: Readable; exit: Promise<number | null>; kill(signal?: NodeJS.Signals): void };

/** How the host starts processes as uid `agent`. The image uses sudo to a fixed helper; tests spawn directly. */
export interface AgentSpawner {
  spawn(spec: { argv: string[]; env: Record<string, string>; cwd: string }): AgentProcess;
  /** End every process of uid `agent` (revoke, Lock, budget stop). */
  killAll(): Promise<void>;
}

/** Spawn as the current user. Tests, and the agent-exec helper itself. */
export class DirectSpawner implements AgentSpawner {
  private readonly live = new Set<ChildProcess>();

  spawn(spec: { argv: string[]; env: Record<string, string>; cwd: string }): AgentProcess {
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    this.live.add(child);
    const exit = new Promise<number | null>((resolve) => {
      child.once('exit', (code, signal) => {
        this.live.delete(child);
        resolve(signal ? null : code);
      });
      child.once('error', () => {
        this.live.delete(child);
        resolve(127);
      });
    });
    return {
      stdout: child.stdout!,
      stderr: child.stderr!,
      exit,
      kill: (signal = 'SIGTERM') => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      },
    };
  }

  async killAll(): Promise<void> {
    for (const child of this.live) {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }
}

/** A turn from admission to exit. `cancelled` is set by Stop, archive and revoke, even before the process exists. */
type TurnSlot = { turnId: string; proc: AgentProcess | null; launchId: string | null; cancelled: boolean };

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
  private channel: ControlChannel | null = null;
  private stopped = false;
  private readonly running = new Map<string, TurnSlot>();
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
          ch.onMessage((msg) => this.onHost(msg));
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
        void this.onOp(msg.op);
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
      this.send({ type: 'reply', id: msg.id, body: this.store.transcriptTail(chat.chatId) as unknown as Record<string, unknown> });
    } else if (msg.what === 'freeze' || msg.what === 'archive-page') {
      void archiveRead({ running: this.running, store: this.store, startArchiving: () => (this.archiving = true) }, msg).then((body) => this.send({ type: 'reply', id: msg.id, body }));
    } else if (msg.what === 'chat-record' && chat) {
      this.send({ type: 'reply', id: msg.id, body: { chat: this.row(chat), transcript: this.store.transcript(chat.chatId) } });
    } else {
      this.send({ type: 'reply', id: msg.id, body: { error: 'not found' } });
    }
  }

  private row(c: Chat): Record<string, unknown> {
    const last = c.turns[c.turns.length - 1];
    return { chatId: c.chatId, title: c.title, ...(c.autoTitle ? { autoTitle: true } : {}), state: c.state, owner: c.owner, turn: last ? { turnId: last.turnId, state: last.state } : null, queued: c.queue.length };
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
    let after: (() => void) | null = null;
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
          const busy = this.running.has(chatId);
          if (busy) chat.queue.push({ opId, text, at: this.now() });
          this.store.upsertChat(chat);
          if (!busy) after = () => this.startTurn(chatId, text, opId);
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
          // Recorded now, before the process may exist: a turn still fetching its launch env never spawns.
          current.cancelled = true;
          after = () => current.proc?.kill('SIGTERM');
          return { events: [['turn', { chatId, turnId: current.turnId, state: 'stopping', dropped: dropped.length }]], receipt: receipt('applied', { stopped: current.turnId, dropped: dropped.map((d) => d.opId) }) };
        }
        case 'archive': {
          if (!chat) return { events: [], receipt: receipt('refused', { reason: 'no such chat' }) };
          if (chat.state === 'archived') return { events: [], receipt: receipt('applied', { already: true }) };
          chat.state = 'archived';
          const dropped = chat.queue.splice(0);
          this.store.upsertChat(chat);
          const current = this.running.get(chatId);
          if (current) {
            current.cancelled = true;
            after = () => current.proc?.kill('SIGTERM');
          }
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
    reply(this.store.receipt(opId)!);
    this.forward(events);
    (after as (() => void) | null)?.();
  }

  private startTurn(chatId: string, text: string, sendOpId: string): void {
    const turnId = newId('t_');
    const slot: TurnSlot = { turnId, proc: null, launchId: null, cancelled: false };
    this.running.set(chatId, slot);
    this.idleSince = null;
    this.forward(
      this.store.commit(() => {
        const chat = this.store.chat(chatId)!;
        chat.turns.push({ turnId, state: 'running', startedAt: this.now() });
        this.store.upsertChat(chat);
        this.store.appendTranscript(chatId, { at: this.now(), role: 'user', text, turnId });
        return { events: [['turn', { chatId, turnId, state: 'running', sendOpId }]] };
      }),
    );
    void this.runTurn(chatId, text, slot);
  }

  private async runTurn(chatId: string, text: string, slot: TurnSlot): Promise<void> {
    let state: 'done' | 'failed' | 'stopped' = 'failed';
    let exitCode: number | null = null;
    try {
      // The first turn on a new volume waits for its clone.
      await this.checkoutReady;
      const launch = await fetchLaunchEnv(this.opts.target, this.opts.machineToken, { workspaceId: this.opts.boot.workspaceId, chatId, harness: this.opts.boot.harness });
      slot.launchId = launch.launchId;
      // Stop, archive or revoke arrived while the launch was being prepared: nothing is spawned.
      if (slot.cancelled) {
        state = 'stopped';
        return;
      }
      const mcp = harnessMcp(this.opts.boot.harness, launch.mcpServers ?? []);
      // The router's launch bearer stays with this host (S4's tunnel); the agent gets only its MCP servers.
      const env = harnessEnv(this.opts.boot.harness, { ...(this.opts.baseEnv ?? {}), ...launch.env, ...mcp.env, ...(await this.githubTrust()) });
      const argv = (this.opts.harness ?? HARNESS_COMMANDS[this.opts.boot.harness as 'claude'] ?? (() => []))(text, { boot: this.opts.boot, env, checkoutDir: this.opts.checkoutDir, mcpArgs: mcp.args, mcpNames: mcp.names ?? [] });
      if (argv.length === 0) throw new Error(`no command for harness ${this.opts.boot.harness}`);
      const proc = this.opts.spawner.spawn({ argv, env, cwd: existsSync(this.opts.checkoutDir) ? this.opts.checkoutDir : this.opts.storeDir });
      slot.proc = proc;
      if (slot.cancelled) proc.kill('SIGTERM');
      const lines = (stream: Readable, role: 'agent' | 'system') =>
        createInterface({ input: stream }).on('line', (line) => !this.stopped && this.store.appendTranscript(chatId, { at: this.now(), role, text: line.slice(0, 16_000), turnId: slot.turnId }));
      lines(proc.stdout, 'agent');
      lines(proc.stderr, 'system');
      exitCode = await proc.exit;
      state = exitCode === 0 ? 'done' : exitCode === null ? 'stopped' : 'failed';
    } catch (err) {
      if (!this.stopped) this.store.appendTranscript(chatId, { at: this.now(), role: 'system', text: `Could not start: ${(err as Error).message}`, turnId: slot.turnId });
    } finally {
      if (slot.launchId) this.send({ type: 'launch-ended', launchId: slot.launchId });
      this.running.delete(chatId);
      if (this.stopped) return; // the machine is stopping: the boot marks a running turn stopped
      const killed = this.killedTurns.delete(slot.turnId);
      let next: { opId: string; text: string } | undefined;
      this.forward(
        this.store.commit(() => {
          const chat = this.store.chat(chatId)!;
          const t = chat.turns.find((x) => x.turnId === slot.turnId);
          if (t) Object.assign(t, { state: killed ? 'killed' : state, endedAt: this.now(), exitCode, ...(slot.launchId ? { launchId: slot.launchId } : {}) });
          if (chat.state === 'open' && !this.archiving) next = chat.queue.shift();
          this.store.upsertChat(chat);
          return { events: [['turn', { chatId, turnId: slot.turnId, state: killed ? 'killed' : state }]] };
        }),
      );
      if (next) this.startTurn(chatId, next.text, next.opId);
      if (this.running.size === 0) this.idleSince = this.now();
    }
  }

  private readonly killedTurns = new Set<string>();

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

  /** The proxy's files, waited for briefly: at boot it may still be writing them. */
  private async githubTrust(): Promise<Record<string, string>> {
    const dir = this.opts.githubTrustDir;
    if (!dir) return {};
    for (let i = 0; i < 100; i++) {
      const env = githubTrustEnv(dir);
      if (env.GIT_CONFIG_SYSTEM) return env;
      await new Promise((r) => setTimeout(r, 100));
    }
    this.say('the egress proxy wrote no CA bundle; GitHub will not be reachable');
    return {};
  }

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
        env: { ...(this.opts.baseEnv ?? {}), ...launch.env, ...(await this.githubTrust()), GIT_TERMINAL_PROMPT: '0' },
        // Not the store (0700 sideboard): the agent clones from the volume's root.
        cwd: dirname(checkoutDir),
      });
      createInterface({ input: proc.stderr }).on('line', (line) => !this.stopped && this.store.appendTranscript('setup', { at: this.now(), role: 'system', text: line.slice(0, 2000) }));
      proc.stdout.resume();
      outcome = (await proc.exit) === 0 ? 'cloned' : 'failed';
    } catch (err) {
      if (!this.stopped) this.store.appendTranscript('setup', { at: this.now(), role: 'system', text: `Could not clone: ${(err as Error).message}` });
    } finally {
      if (launchId) this.send({ type: 'launch-ended', launchId });
    }
    if (this.stopped) return;
    this.forward(this.store.commit(() => ({ events: [['row', { setup: outcome, repo: boot.repo, branch: boot.branch || null }]] })));
  }

  /** Revoke reached this machine (§6.3): end every agent process now; running turns end `killed`. */
  async killLaunches(reason: string): Promise<void> {
    for (const slot of this.running.values()) {
      this.killedTurns.add(slot.turnId);
      slot.cancelled = true;
    }
    await this.opts.spawner.killAll();
    void postAudit(this.opts.target, this.opts.machineToken, [{ event: 'launches-killed', data: { reason, turns: this.running.size } }]).catch(() => {});
  }

  private reportIdle(): void {
    this.send({ type: 'idle', turns: this.running.size, scripts: 0, terminals: 0, clients: 0, idleSinceMs: this.idleSince });
  }

  runningTurns(): number {
    return this.running.size;
  }
}

export function checkoutPath(work: string): string {
  return join(work, 'checkout');
}
