/**
 * Prompt automations on a whole cloud host
 * (docs/system/cloud-automations-prompts.md): a real relay, host and workspace
 * pool, the real claims and budget, a fake Fly, and a stand-in for each
 * machine's workspace host that speaks the control channel. All data is made up.
 */
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { automationReplyType } from '../automation/wire.js';
import { signPromptSpec } from '../automation/prompt-spec.js';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import type { WorkspaceMachineSpec } from '../fly/fly-workspaces.js';
import { alertsOf } from '../host/host-automation-alerts.js';
import { connectAutomationRuns } from '../host/host-automation-path.js';
import { startAutomations } from '../host/host-automation-run.js';
import { automationLeadOf, tickAutomations } from '../host/host-automation-wiring.js';
import type { PoolLimits } from '../host/host-pool.js';
import { pushOf } from '../host/host-push.js';
import type { SpritesApi, UsageRow } from '../sprites/sprites-api.js';
import { openControl, type ControlChannel } from '../workspace/host-link.js';
import { PROMPT_RUN_OP, type PromptRunPayload } from '../workspace/prompt-run-wire.js';
import { STACK_PROTOCOL, WORKSPACE_PATHS, type HostToWorkspace, type WorkspaceBoot, type WorkspaceEvent } from '../workspace/wire.js';
import { startCloudStack, until } from './cloud-stack.js';
import { approveAsOwner } from './flows.js';
import { startPool } from './pool-stack.js';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
const STACK = 'test';
const WGEN = 'g1';

export type RunOp = { opId: string; kind: string; target: string; principal: string; fp: string; payload: PromptRunPayload };

/** What a stand-in does with a run it is given. */
export type Behave = (stand: Stand, op: RunOp) => void;

/** Says the run is going, then that its turn finished. */
export const finishes: Behave = (stand, op) => {
  stand.turn(op, 'running');
  stand.turn(op, 'done');
};

/** One machine's workspace host, as far as the cloud host can tell. */
export class Stand {
  private channel: ControlChannel | null = null;
  private seq = 0;
  private stopped = false;
  private readonly chats = new Map<string, string>();

  constructor(
    readonly boot: WorkspaceBoot,
    private readonly target: { host: string; port: number; pin: string },
    private readonly token: string,
    private readonly rig: { behave: Behave; swallow: number; ops: RunOp[]; ran: Set<string> },
  ) {}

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
      this.seq = message.journaled.find((g) => g.wgen === WGEN)?.lastSeq ?? 0;
      this.channel?.send({ type: 'ready' });
    } else if (message.type === 'read') {
      const chats = [...this.chats].map(([chatId, state]) => ({ chatId, title: 'Run', turn: { state }, queued: 0 }));
      this.channel?.send({ type: 'reply', id: message.id, body: message.what === 'row' ? { chats, asks: [], notes: [], setupRunning: false } : {} });
    } else if (message.type === 'op') {
      const op = message.op as unknown as RunOp;
      if (op.kind !== PROMPT_RUN_OP) return;
      this.rig.ops.push(op);
      // An answer that never arrives: the host sends it again.
      if (this.rig.swallow > 0) return void this.rig.swallow--;
      this.channel?.send({ type: 'op-result', opId: op.opId, state: 'applied' });
      // A workspace keeps receipts across its stops: a run it has is answered, not run again.
      if (this.rig.ran.has(op.opId)) return;
      this.rig.ran.add(op.opId);
      this.rig.behave(this, op);
    }
  }

  event(kind: WorkspaceEvent['kind'], body: Record<string, unknown>): void {
    const seq = ++this.seq;
    this.channel?.send({ type: 'events', events: [{ id: `${this.boot.workspaceId}:${WGEN}:${seq}`, wgen: WGEN, seq, kind, at: Date.now(), body }] });
  }

  turn(op: RunOp, state: string, cannot?: string): void {
    this.chats.set(op.payload.chatId, state);
    this.event('turn', { chatId: op.payload.chatId, turnId: `t_${op.payload.run.slice(-8)}`, state, promptRun: { run: op.payload.run, ...(cannot ? { cannot } : {}) } });
  }

  ask(op: RunOp): void {
    this.chats.set(op.payload.chatId, 'running');
    this.event('ask', { chatId: op.payload.chatId, askId: `q_${op.payload.run.slice(-8)}`, header: 'Which list?', options: ['Open', 'Closed'] });
  }
}

export type RigOptions = {
  limits?: Partial<PoolLimits>;
  /** The automations' month. */
  monthlyCents?: number;
  limitMs?: number;
  /** Unset: the host lists both features. */
  lists?: string[];
};

export async function promptRig(opts: RigOptions = {}) {
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const stack = await startCloudStack();
  await stack.startHost({ now, lists: opts.lists ?? [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE], lead: { leadTickMs: 1_000_000_000 } });
  await until(() => stack.host.relayMerged, 5000, 'host merged');
  const { mac } = await approveAsOwner(stack);
  await until(() => stack.host.hostState === 'serving' && stack.host.relayLive(), 5000, 'host serving');

  const rig = { behave: finishes, swallow: 0, ops: [] as RunOp[], ran: new Set<string>() };
  const stands = new Map<string, Stand>();
  const pool = await startPool(stack, {
    boot: false,
    now,
    limits: { maxCreatesPerHour: 100, ...opts.limits },
    standIn: {
      boot(machine, spec: WorkspaceMachineSpec, port) {
        const file = (path: string) => spec.files.find((f) => f.guestPath === path)!.rawValue;
        const boot = JSON.parse(file(WORKSPACE_PATHS.workspace)) as WorkspaceBoot;
        const stand = new Stand(boot, { host: '127.0.0.1', port, pin: file(WORKSPACE_PATHS.hostKey).trim() }, file(WORKSPACE_PATHS.machineToken).trim(), rig);
        stands.set(machine.id, stand);
        void stand.connect();
      },
      stop: (machine) => stands.get(machine.id)?.close(),
    },
  });
  pool.workspaces.deps.forwardTimeoutMs = 200;

  /** What `/v1/usage` answers, or a failure. */
  const usage: { rows: UsageRow[]; fails: boolean } = { rows: [], fails: false };
  const api = { listSprites: async () => [] } as unknown as SpritesApi;
  const runner = startAutomations(stack.host, {
    stack: STACK,
    template: 'unused',
    checkpoint: 'unused',
    maxMonthlyCents: opts.monthlyCents ?? 2000,
    api,
    fork: api,
    usage: {
      usage: async () => {
        if (usage.fails) throw new Error('usage is down');
        return usage.rows;
      },
    } as unknown as SpritesApi,
    now,
  })!;
  connectAutomationRuns(stack.host, { runner, stack: STACK, link: { host: '127.0.0.1', port: 1 }, prompts: { retryMs: 30, ...(opts.limitMs ? { limitMs: opts.limitMs } : {}) } });
  // The host fires for a Mac only once it has said it claims prompt automations; then it goes quiet.
  await mac.request({ type: 'automation-beat', boot: 'rig', seq: 1, runs: [], prompts: true }, [automationReplyType('rig', 1)], 5000);

  const pushed: string[] = [];
  const push = pushOf(stack.host);
  const alert = push.alert.bind(push);
  push.alert = (kind) => {
    pushed.push(kind);
    alert(kind);
  };

  const tick = (ms = 1000) => tickAutomations(stack.host, ms);
  /** Time passes with no word from the Mac. */
  const pass = (ms: number) => {
    clock.skew += ms;
    tick(ms);
  };

  const spec = (over: Partial<PromptAutomationSpec> = {}): PromptAutomationSpec => ({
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
  /** Switched on and sent; the claims have it from the next tick. */
  const put = async (made: PromptAutomationSpec = spec(), paused = false) => {
    const reply = await send({ cmd: 'prompt-put', approval: approval(made), paused });
    tick();
    return reply;
  };

  const rows = () => stack.host.machines.all().filter((r) => r.state !== 'archived');
  const runsOf = (id = 'morning-notes') => alertsOf(stack.host).store.index().runs.filter((r) => r.automationId === id);

  return {
    stack,
    mac,
    pool,
    clock,
    now,
    usage,
    runner,
    stands,
    pushed,
    tick,
    pass,
    spec,
    send,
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
    async close() {
      for (const stand of stands.values()) stand.close();
      runner.close();
      await pool.close();
      await stack.close();
    },
  };
}

export type PromptRig = Awaited<ReturnType<typeof promptRig>>;
