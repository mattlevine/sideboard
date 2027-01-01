/**
 * Prompt automations on a whole cloud host
 * (docs/system/cloud-automations-prompts.md): a real relay, host and workspace
 * pool, the real claims and budget, a fake Fly, and a stand-in for each
 * machine's workspace host that speaks the control channel. All data is made up.
 */
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { automationReplyType } from '../automation/wire.js';
import { signGrant, signSet, sourceHashes, versionOf } from '../automation/grant.js';
import { promptVersionOf, signPromptSpec } from '../automation/prompt-spec.js';
import { AUTOMATIONS_FEATURE, type AutomationFile, type AutomationGrant } from '../automation/types.js';
import { resumeSession } from '../client/client-flows.js';
import type { WorkspaceMachineSpec } from '../fly/fly-workspaces.js';
import { alertsOf } from '../host/host-automation-alerts.js';
import { connectAutomationRuns } from '../host/host-automation-path.js';
import { startAutomations } from '../host/host-automation-run.js';
import { automationLeadOf, tickAutomations } from '../host/host-automation-wiring.js';
import type { PoolLimits } from '../host/host-pool.js';
import { pushOf } from '../host/host-push.js';
import type { SpritesApi, UsageRow } from '../sprites/sprites-api.js';
import { fetchLaunchEnv, openControl, type ControlChannel } from '../workspace/host-link.js';
import { PROMPT_RUN_OP, type PromptRunPayload, type PromptRunTrial } from '../workspace/prompt-run-wire.js';
import { parseRunBundle, runDigest, runParts, type RunBundle, type RunReturn } from '../workspace/run-folder-wire.js';
import { STACK_PROTOCOL, WORKSPACE_PATHS, type HostToWorkspace, type WorkspaceBoot, type WorkspaceEvent } from '../workspace/wire.js';
import { startCloudStack, until } from './cloud-stack.js';
import { approveAsOwner } from './flows.js';
import { startPool } from './pool-stack.js';
import { USES_NOTHING } from './run-uses-fixture.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
const STACK = 'test';
const WGEN = 'g1';

export type RunOp = { opId: string; kind: string; target: string; principal: string; fp: string; payload: PromptRunPayload };

/** What every stand-in shares with the test. */
export type RigState = {
  behave: Behave;
  swallow: number;
  refuse: string | null;
  /** Refuses the next operation only. */
  refuseNext: string | null;
  ops: RunOp[];
  /** What a run's agent says at its end; null: only OK; empty: nothing. */
  says: string | null;
  ran: Map<string, string>;
  /** Every bundle a machine was sent, as text. */
  bundles: string[];
  /** The workspaces refuse the files they are sent, with this reason. */
  refuseFiles: string | null;
  /** What a run leaves: the return itself, its raw text, or nothing. */
  returns: (bundle: RunBundle) => RunReturn | string | null;
};

/** What a stand-in does with a run it is given. */
export type Behave = (stand: Stand, op: RunOp) => void;

/** Says the run is going, then that its turn finished. */
export const finishes: Behave = (stand, op) => {
  stand.turn(op, 'running');
  stand.turn(op, 'done');
};

/** One machine's workspace host, as far as the cloud host can tell. */
export class Stand {
  /** The names the machine's outer network was limited to; unset for the public web. */
  egressDomains?: string[] | undefined;
  private channel: ControlChannel | null = null;
  private seq = 0;
  private stopped = false;
  private readonly chats = new Map<string, string>();
  private incoming: string[] = [];
  private outgoing: string[] = [];
  /** Every event this machine has had: one the host missed is sent when it is back. */
  private readonly sent: WorkspaceEvent[] = [];

  constructor(
    readonly boot: WorkspaceBoot,
    readonly target: { host: string; port: number; pin: string },
    readonly token: string,
    private readonly rig: RigState,
  ) {}

  /** What this machine's workspace host asks for before it starts its agent. */
  launchEnv(harness = 'claude') {
    return fetchLaunchEnv(this.target, this.token, { workspaceId: this.boot.workspaceId, chatId: 'c', harness });
  }

  /** The host restarted: it listens somewhere new. */
  async reconnect(port: number): Promise<void> {
    this.close();
    this.target.port = port;
    this.stopped = false;
    await this.connect();
  }

  async connect(): Promise<void> {
    while (!this.stopped) {
      try {
        const channel = await openControl(this.target, this.token);
        if (this.stopped) return channel.close();
        this.channel = channel;
        channel.onMessage((message) => this.heard(message));
        channel.send({ type: 'hello', workspaceId: this.boot.workspaceId, stackProtocol: STACK_PROTOCOL, release: 'test', features: ['orchestration', 'automation'], generations: [], taintMarker: 'present' });
        return;
      } catch {
        // The registry row does not name the machine until its create returns.
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }

  close(): void {
    this.stopped = true;
    this.channel?.close();
    this.channel = null;
  }

  private heard(message: HostToWorkspace): void {
    if (message.type === 'welcome') {
      const journaled = message.journaled.find((g) => g.wgen === WGEN)?.lastSeq ?? 0;
      this.seq = Math.max(this.seq, journaled);
      const missed = this.sent.filter((e) => e.seq > journaled);
      this.channel?.send({ type: 'ready' });
      if (missed.length) this.channel?.send({ type: 'events', events: missed });
    } else if (message.type === 'read') {
      const chats = [...this.chats].map(([chatId, state]) => ({ chatId, title: 'Run', turn: { state }, queued: 0 }));
      this.channel?.send({ type: 'reply', id: message.id, body: message.what === 'row' ? { chats, asks: [], notes: [], setupRunning: false } : {} });
    } else if (message.type === 'run-files') {
      this.incoming[message.part] = message.data;
      if (this.incoming.filter(Boolean).length < message.parts) return;
      const text = this.incoming.join('');
      this.incoming = [];
      this.rig.bundles.push(text);
      // What a workspace checks, and answers with.
      const bundle = parseRunBundle(text);
      const body = this.rig.refuseFiles !== null ? { ok: false, error: this.rig.refuseFiles } : bundle ? { ok: true, bundle: runDigest(text) } : { ok: false, error: 'not a bundle' };
      this.channel?.send({ type: 'reply', id: message.id, body });
    } else if (message.type === 'run-return') {
      if (message.part === 0) {
        // A run that was sent no files has no bundle, and may still leave something.
        const bundle = this.rig.bundles.map((t) => parseRunBundle(t)!).filter((b) => b.run === message.run).at(-1);
        const back = this.rig.returns(bundle ?? ({ run: message.run, files: [] } as unknown as RunBundle));
        this.outgoing = back === null ? [] : typeof back === 'string' ? [back] : runParts(this.rig.says ? { ...back, reply: this.rig.says } : back);
      }
      const data = this.outgoing[message.part];
      this.channel?.send({ type: 'reply', id: message.id, body: data === undefined ? { ok: false, error: 'nothing to return' } : { ok: true, parts: this.outgoing.length, data } });
    } else if (message.type === 'op-status') {
      // By its receipts, which outlive its stops.
      this.channel?.send({ type: 'op-status', id: message.id, results: message.ops.map((o) => ({ ...o, state: this.rig.ran.has(o.opId) ? 'applied' : 'none' })) });
    } else if (message.type === 'op') {
      const op = message.op as unknown as RunOp;
      if (op.kind !== PROMPT_RUN_OP) return;
      this.rig.ops.push(op);
      // An answer that never arrives: the host sends it again.
      if (this.rig.swallow > 0) return void this.rig.swallow--;
      const refused = (reason: string) => this.channel?.send({ type: 'op-result', opId: op.opId, state: 'refused', outcome: { reason } });
      const next = this.rig.refuseNext;
      if (next !== null) {
        this.rig.refuseNext = null;
        return void refused(next);
      }
      if (this.rig.refuse !== null) return void refused(this.rig.refuse);
      // A workspace keeps receipts across its stops: a run it has is answered, not run again.
      const had = this.rig.ran.get(op.opId);
      if (had !== undefined && had !== op.fp) return void refused('opId-reused');
      this.channel?.send({ type: 'op-result', opId: op.opId, state: 'applied' });
      if (had !== undefined) return;
      this.rig.ran.set(op.opId, op.fp);
      this.rig.behave(this, op);
    }
  }

  event(kind: WorkspaceEvent['kind'], body: Record<string, unknown>): void {
    const seq = ++this.seq;
    const event = { id: `${this.boot.workspaceId}:${WGEN}:${seq}`, wgen: WGEN, seq, kind, at: Date.now(), body };
    this.sent.push(event);
    this.channel?.send({ type: 'events', events: [event] });
  }

  /** `trial`: what a trial run's turn says of itself; a trial's is marked as one, as a workspace marks it. */
  turn(op: RunOp, state: string, cannot?: string, trial: PromptRunTrial | undefined = op.payload.trial ? {} : undefined, error?: string): void {
    this.chats.set(op.payload.chatId, state);
    const { says } = this.rig;
    const ending = state === 'running' ? {} : says ? { loud: 'words' } : says === '' && state === 'done' && !cannot ? { loud: 'none' } : {};
    this.event('turn', { chatId: op.payload.chatId, turnId: `t_${op.payload.run.slice(-8)}`, state, promptRun: { run: op.payload.run, ...(cannot ? { cannot } : {}), ...(error ? { error } : {}), ...ending, ...(trial ? { trial } : {}) } });
  }

  ask(op: RunOp): void {
    this.chats.set(op.payload.chatId, 'running');
    this.event('ask', { chatId: op.payload.chatId, askId: `q_${op.payload.run.slice(-8)}`, header: 'Which list?', options: ['Open', 'Closed'] });
  }
}

export const madeFile = (path: string, role: AutomationFile['role'], text: string): AutomationFile => ({ path, role, mtimeMs: 1, bytes: Buffer.from(text).toString('base64url') });

/** The Mac puts a command automation under `id`, as it does when the schedule is one now. */
export async function takeOverByCommand(r: PromptRig, id: string): Promise<void> {
  const script = '/Users/alex/code/widgets/check.py';
  const files = [madeFile(script, 'source', 'print("OK")\n')];
  const grant: AutomationGrant = {
    id,
    name: 'Morning notes',
    when: { kind: 'every', every: '2h' },
    chatId: 'chat-1',
    command: `python3 ${script}`,
    cwd: '/Users/alex/code/widgets',
    home: '/Users/alex',
    variables: {},
    keyNames: [],
    timeoutMinutes: 5,
    sourceFiles: [script],
    stateFiles: [],
    limits: { maxRequestsPerRun: 10 },
    safeToRunTwice: false,
  };
  const host = r.stack.host.identity.publicKey;
  await r.send({
    cmd: 'put',
    approval: signGrant(r.mac.device, { grant, host, at: r.now() }),
    set: signSet(r.mac.device, { id, version: versionOf(grant, sourceHashes(files)), host, at: r.now() }),
    files,
    keys: {},
    paused: false,
  });
}

export type RigOptions = {
  limits?: Partial<PoolLimits>;
  /** The automations' month. */
  monthlyCents?: number;
  limitMs?: number;
  /** Unset: the host lists both features. */
  lists?: string[];
  /** Fake Vercel and Supabase, for what a run asks them through the host. */
  upstream?: { vercel: string; supabase: string };
};

export async function promptRig(opts: RigOptions = {}) {
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const stack = await startCloudStack();
  const start = () => stack.startHost({ now, lists: opts.lists ?? [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE], lead: { leadTickMs: 1_000_000_000 }, ...(opts.upstream ? { connections: { upstream: opts.upstream } } : {}) });
  await start();
  await until(() => stack.host.relayMerged, 5000, 'host merged');
  const { mac } = await approveAsOwner(stack);
  await until(() => stack.host.hostState === 'serving' && stack.host.relayLive(), 5000, 'host serving');

  const rig: RigState = {
    behave: finishes,
    swallow: 0,
    refuse: null,
    refuseNext: null,
    ops: [],
    says: null,
    ran: new Map(),
    bundles: [],
    refuseFiles: null,
    // By default a run leaves the state files it was given, unchanged.
    returns: (bundle) => ({ v: 2, run: bundle.run, state: bundle.files.filter((f) => f.role === 'state'), command: null, missing: [] }),
  };
  const stands = new Map<string, Stand>();
  /** What `/v1/usage` answers, a failure, or no answer at all. */
  const usage: { rows: UsageRow[]; fails: boolean; hangs: boolean } = { rows: [], fails: false, hangs: false };
  const api = { listSprites: async () => [] } as unknown as SpritesApi;
  const pushed: string[] = [];
  /** Where the host listens now; a machine booted by the first pool’s callback dials here too. */
  let listening = 0;

  /** One host process: its pool, its automations and its pushes. */
  const serve = async (fly?: Awaited<ReturnType<typeof startPool>>['fly']) => {
    const pool = await startPool(stack, {
      boot: false,
      now,
      limits: { maxCreatesPerHour: 100, ...opts.limits },
      ...(fly ? { fly } : {}),
      standIn: {
        boot(machine, spec: WorkspaceMachineSpec) {
          const file = (path: string) => spec.files.find((f) => f.guestPath === path)!.rawValue;
          const boot = JSON.parse(file(WORKSPACE_PATHS.workspace)) as WorkspaceBoot;
          const stand = new Stand(boot, { host: '127.0.0.1', port: listening, pin: file(WORKSPACE_PATHS.hostKey).trim() }, file(WORKSPACE_PATHS.machineToken).trim(), rig);
          stand.egressDomains = spec.egressDomains;
          stands.set(machine.id, stand);
          void stand.connect();
        },
        stop: (machine) => stands.get(machine.id)?.close(),
      },
    });
    listening = pool.port;
    pool.workspaces.deps.forwardTimeoutMs = 200;
    const runner = startAutomations(stack.host, {
      stack: STACK,
      template: 'unused',
      checkpoint: 'unused',
      maxMonthlyCents: opts.monthlyCents ?? 2000,
      api,
      fork: api,
      usage: {
        usage: async () => {
          if (usage.hangs) await new Promise(() => undefined);
          if (usage.fails) throw new Error('usage is down');
          return usage.rows;
        },
      } as unknown as SpritesApi,
      now,
    })!;
    connectAutomationRuns(stack.host, { runner, stack: STACK, link: { host: '127.0.0.1', port: 1 }, prompts: { retryMs: 30, ...(opts.limitMs ? { limitMs: opts.limitMs } : {}) } });
    const push = pushOf(stack.host);
    const alert = push.alert.bind(push);
    push.alert = (kind) => {
      pushed.push(kind);
      alert(kind);
    };
    return { pool, runner };
  };
  let serving = await serve();
  // The host fires for a Mac only once it has said it claims prompt automations; then it goes quiet.
  await mac.request({ type: 'automation-beat', boot: 'rig', seq: 1, runs: [], prompts: true }, [automationReplyType('rig', 1)], 5000);

  /**
   * The host process ends and another starts on the same disk and the same Fly.
   * The machines go on: `whileDown` is what happens on them meanwhile.
   */
  const restart = async (whileDown: () => void = () => undefined) => {
    const old = serving;
    old.runner.close();
    old.pool.pool.close();
    old.pool.workspaces.close();
    stack.stopHost();
    await old.pool.workspaces.host.router.close();
    for (const stand of stands.values()) stand.close();
    whileDown();
    await start();
    await until(() => stack.host.relayMerged, 5000, 'host merged again');
    serving = await serve(old.pool.fly);
    // It holds until a device has attested this boot.
    await resumeSession(mac);
    await until(() => stack.host.hostState === 'serving' && stack.host.relayLive(), 5000, 'host serving again');
    const up = [...stands].filter(([id]) => serving.pool.fly.apps.get(serving.pool.app)!.machines.some((m) => m.id === id && m.state === 'started'));
    await Promise.all(up.map(([, stand]) => stand.reconnect(listening)));
    await until(() => up.every(([id]) => stack.host.router.control(id)), 5000, 'machines back');
  };

  const tick = (ms = 1000) => tickAutomations(stack.host, ms);
  /** Time passes with no word from the Mac. */
  const pass = (ms: number) => {
    clock.skew += ms;
    tick(ms);
  };

  const spec = (over: Partial<PromptAutomationSpec> = {}): PromptAutomationSpec => ({
    v: 2,
    uses: USES_NOTHING,
    id: 'morning-notes',
    name: 'Morning notes',
    when: { kind: 'every', every: '2h' },
    prompt: 'Summarize yesterday’s commits.',
    attachments: [{ id: 'a1', name: 'notes.md', kind: 'file', content: 'made up' }],
    chatId: null,
    project: { projectId: 'proj_1', repo: 'example/widgets', path: '/Users/alex/code/widgets' },
    agent: 'claude',
    model: null,
    effort: 'high',
    fast: null,
    planMode: false,
    autonomy: null,
    archiveChat: false,
    home: '/Users/alex',
    ...over,
  });

  let sends = 0;
  /** One command, as the owner Mac sends it. */
  const send = async (command: unknown) => {
    const id = `cmd-${++sends}`;
    return mac.request({ type: 'automation-part', id, part: 0, last: true, text: JSON.stringify(command) }, ['automation-ok'], 5000);
  };
  let signedAt = 0;
  const approval = (made: PromptAutomationSpec) => signPromptSpec(mac.device, { spec: made, host: stack.host.identity.publicKey, at: (signedAt = Math.max(signedAt + 1, now())) });
  /** A made-up file for each one the spec reads; a state file is uploaded only where a test gives it. */
  const sourcesOf = (made: PromptAutomationSpec) => [...made.uses.source, ...made.uses.instructions].map((path) => madeFile(path, 'source', `made up: ${path}`));
  /** The command that switches one on. */
  const putCommand = (made: PromptAutomationSpec, paused = false, over: { files?: AutomationFile[]; keys?: Record<string, string> } = {}) => {
    const host = stack.host.identity.publicKey;
    const signed = approval(made);
    const files = over.files ?? sourcesOf(made);
    const set = signSet(mac.device, { id: made.id, version: promptVersionOf(made, files), host, at: signed.at });
    return { cmd: 'prompt-put', approval: signed, set, files, keys: over.keys ?? {}, paused };
  };
  /** Switched on and sent; the claims have it from the next tick. */
  const put = async (made: PromptAutomationSpec = spec(), paused = false, over: { files?: AutomationFile[]; keys?: Record<string, string> } = {}) => {
    const reply = await send(putCommand(made, paused, over));
    tick();
    return reply;
  };

  const rows = () => stack.host.machines.all().filter((r) => r.state !== 'archived');
  const runsOf = (id = 'morning-notes') => alertsOf(stack.host).store.index().runs.filter((r) => r.automationId === id);

  return {
    stack,
    mac,
    get pool() {
      return serving.pool;
    },
    clock,
    now,
    usage,
    get runner() {
      return serving.runner;
    },
    restart,
    stands,
    pushed,
    tick,
    pass,
    spec,
    send,
    approval,
    putCommand,
    put,
    rows,
    runsOf,
    lead: () => automationLeadOf(stack.host)!,
    alerts: () => alertsOf(stack.host).store.index().alerts,
    /** Every `prompt-run` any machine was sent. */
    ops: () => rig.ops,
    set behave(next: Behave) {
      rig.behave = next;
    },
    set swallow(n: number) {
      rig.swallow = n;
    },
    /** Every bundle a machine was sent, as text. */
    bundles: () => rig.bundles,
    set returns(next: RigState['returns']) {
      rig.returns = next;
    },
    set refuseFiles(reason: string | null) {
      rig.refuseFiles = reason;
    },
    /** The workspaces refuse the runs they are sent, with this reason. */
    set refuse(reason: string | null) {
      rig.refuse = reason;
    },
    set says(words: string | null) {
      rig.says = words;
    },
    set refuseNext(reason: string | null) {
      rig.refuseNext = reason;
    },
    async close() {
      for (const stand of stands.values()) stand.close();
      serving.runner.close();
      await serving.pool.close();
      await stack.close();
    },
  };
}

export type PromptRig = Awaited<ReturnType<typeof promptRig>>;
