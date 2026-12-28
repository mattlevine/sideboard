import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FlyHttpError } from '../fly/fly-http.js';
import { type FlyApi, type FlyExecResult, type FlyMachine, type FlyMachineSpec, type FlyMachineState, type FlyVolume, type HostCode } from '../fly/fly-api.js';
import { FLY_EVENTS_LIMIT, type FlySnapshot, type MachineEvent, type WorkspaceFlyApi, type WorkspaceMachineSpec } from '../fly/fly-workspaces.js';

/**
 * A fake Fly for the S1c checks: it keeps apps, secrets (names and values),
 * volumes and machines in memory and records every call in order. A machine
 * "runs" through `boot`, which the test wires to an in-process cloud host
 * with the machine's env plus the app's secrets, as Fly injects them. `exec`
 * reads files from that host's volume, as the exec endpoint would.
 */

export type FlyCall = { method: string; app?: string; args: unknown; at: number };

type App = { name: string; org: string; network: string; secretsVersion: number; secrets: Map<string, string>; volumes: FlyVolume[]; machines: (FlyMachine & { spec: FlyMachineSpec })[]; ips: { address: string; type: string }[] };

export class FakeFly implements FlyApi, WorkspaceFlyApi {
  readonly calls: FlyCall[] = [];
  readonly apps = new Map<string, App>();
  /** Every value ever passed to setSecrets, for leak searches. */
  readonly secretHistory: Record<string, string>[] = [];

  constructor(
    private readonly hooks: {
      /** Start (or restart) the machine with this env; return the directory of its volume. */
      boot?: (app: string, machine: FlyMachine, env: Record<string, string>) => Promise<string> | string;
      stop?: (app: string, machine: FlyMachine) => void;
      orgs?: string[];
      /** Workspace machines: start a real workspace host for this machine (its files hold the boot). */
      bootWorkspace?: (app: string, machine: FlyMachine, spec: WorkspaceMachineSpec) => Promise<void> | void;
      stopWorkspace?: (app: string, machine: FlyMachine) => Promise<void> | void;
      now?: () => number;
    } = {},
  ) {}

  // ── The workspaces app (S2b) ──────────────────────────────────────────────

  private readonly wsSpecs = new Map<string, WorkspaceMachineSpec>();
  private readonly events = new Map<string, MachineEvent[]>();
  readonly snapshots = new Map<string, FlySnapshot[]>();
  private readonly metadataOf = new Map<string, Record<string, string>>();
  /** Every volume ever created, by id (a deleted one keeps its row here, as Fly does for 24 h). */
  readonly volumesEver = new Map<string, FlyVolume & { deleted: boolean }>();
  /** Tests: a `start` sent to Fly that then times out (the machine still starts), once per id listed. */
  readonly startTimesOut = new Set<string>();
  /** Tests: a `create` sent to Fly that then times out; `created` says whether Fly made it. */
  createTimesOut: { created: boolean } | null = null;
  /** Tests: machines Fly holds in `starting`. */
  readonly holdStarting = new Set<string>();
  /** Tests: an events read for this machine is answered as of the call, but only once this settles (a slow response). */
  readonly holdEvents = new Map<string, Promise<void>>();
  /** Tests: machines whose event history is hidden (null) or has a gap. */
  readonly hideEvents = new Set<string>();
  /** Tests: a start request reaches Fly only once this settles (Lock can list the machines meanwhile). */
  readonly holdStart = new Map<string, Promise<void>>();
  /** Tests: a stopped machine stays `stopping` this long, refusing a start (412) as Fly does. */
  stopDelayMs = 0;
  /** Tests: every workspace machine create takes this long (concurrent creates overlap). */
  createDelayMs = 0;

  /** Tests: Fly keeps only the newest `keep` events of a machine (a history with a gap). */
  trimEvents(id: string, keep: number): void {
    const list = this.events.get(id) ?? [];
    this.events.set(id, list.slice(Math.max(0, list.length - keep)));
  }

  /** Tests: make every Machines API call fail (token expired, API down). */
  down: string | null = null;
  /** Tests: the token this fake accepts on the workspaces app; `useToken` sets the caller's. */
  private clock(): number {
    return (this.hooks.now ?? Date.now)();
  }

  private event(id: string, status: string): void {
    const list = this.events.get(id) ?? [];
    list.push({ type: status === 'created' ? 'launch' : status === 'started' ? 'start' : status === 'stopped' ? 'exit' : 'update', status, timestamp: this.clock() });
    this.events.set(id, list);
  }

  private guard(method: string, app: string, args: unknown): void {
    this.record(method, app, args);
    if (this.down) throw new FlyHttpError(503, `Fly ${method}: ${this.down}`);
  }

  private wsMachine(app: string, id: string) {
    const m = this.app(app).machines.find((x) => x.id === id);
    if (!m) throw new FlyHttpError(404, `Fly: machine ${id} not found`);
    return m;
  }

  async createWorkspaceVolume(app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume> {
    this.guard('createWorkspaceVolume', app, input);
    const vol: FlyVolume = { id: `vol_${randomBytes(6).toString('hex')}`, ...input, autoBackupEnabled: false, snapshotRetention: 1 };
    this.app(app).volumes.push(vol);
    this.volumesEver.set(vol.id, { ...vol, deleted: false });
    return vol;
  }

  async destroyVolume(app: string, volumeId: string): Promise<void> {
    this.guard('destroyVolume', app, { volumeId });
    const a = this.app(app);
    a.volumes = a.volumes.filter((v) => v.id !== volumeId);
    const ever = this.volumesEver.get(volumeId);
    if (ever) ever.deleted = true;
  }

  async listSnapshots(app: string, volumeId: string): Promise<FlySnapshot[]> {
    this.guard('listSnapshots', app, { volumeId });
    return [...(this.snapshots.get(volumeId) ?? [])];
  }

  async createSnapshot(app: string, volumeId: string): Promise<void> {
    this.guard('createSnapshot', app, { volumeId });
    this.snapshots.set(volumeId, [...(this.snapshots.get(volumeId) ?? []), { id: `vs_${randomBytes(4).toString('hex')}`, createdAt: this.clock(), retentionDays: 1 }]);
  }

  async createWorkspaceMachine(app: string, spec: WorkspaceMachineSpec): Promise<FlyMachine & { privateIp?: string }> {
    this.guard('createWorkspaceMachine', app, { ...spec, files: spec.files.map((f) => ({ guestPath: f.guestPath, bytes: f.rawValue.length })) });
    const timeout = this.createTimesOut;
    this.createTimesOut = null;
    if (this.createDelayMs > 0) await new Promise((r) => setTimeout(r, this.createDelayMs));
    if (timeout && !timeout.created) throw new FlyHttpError(504, 'Fly POST machines: 504 timeout');
    const machine = { id: randomBytes(7).toString('hex'), state: 'created' as FlyMachineState, image: spec.image, region: spec.region, metadata: { ...spec.metadata }, spec: { name: spec.name, region: spec.region, image: spec.image, env: spec.env, guest: spec.guest, mount: { volume: spec.volumeId, path: '/work' }, metadata: spec.metadata, services: [] as [], restart: 'no' as const } };
    this.app(app).machines.push(machine);
    this.wsSpecs.set(machine.id, spec);
    this.metadataOf.set(machine.id, { ...spec.metadata });
    this.event(machine.id, 'created');
    await this.bootWs(app, machine.id);
    if (timeout) throw new FlyHttpError(504, 'Fly POST machines: 504 timeout');
    const { spec: _s, ...out } = machine;
    return out;
  }

  private async bootWs(app: string, id: string): Promise<void> {
    const m = this.wsMachine(app, id);
    if (this.holdStarting.has(id)) {
      m.state = 'starting';
      return;
    }
    m.state = 'started';
    this.event(id, 'started');
    await this.hooks.bootWorkspace?.(app, { id: m.id, state: m.state, image: m.image, region: m.region, metadata: m.metadata }, this.wsSpecs.get(id)!);
  }

  async getMachine(app: string, id: string): Promise<(FlyMachine & { privateIp?: string }) | null> {
    this.guard('getMachine', app, { id });
    const m = this.app(app).machines.find((x) => x.id === id);
    if (!m) return null;
    return { id: m.id, state: m.state, image: m.image, region: m.region, metadata: { ...(this.metadataOf.get(id) ?? m.metadata) }, version: `v${id}` };
  }

  async startMachine(app: string, id: string): Promise<void> {
    this.guard('startMachine', app, { id });
    // Tests: the start request is in flight; Fly acts on it only once this settles.
    await this.holdStart.get(id);
    const m = this.wsMachine(app, id);
    // As Fly does mid-transition: a machine still stopping cannot be started yet.
    if (m.state === 'stopping') throw new FlyHttpError(412, 'Fly POST start: 412 failed_precondition: machine is stopping');
    if (m.state !== 'started') await this.bootWs(app, id);
    if (this.startTimesOut.delete(id)) throw new FlyHttpError(504, 'Fly POST start: 504 timeout');
  }

  async stopMachine(app: string, id: string): Promise<void> {
    this.guard('stopMachine', app, { id });
    const m = this.wsMachine(app, id);
    if (m.state === 'stopped' || m.state === 'stopping') return;
    await this.hooks.stopWorkspace?.(app, { id: m.id, state: m.state, image: m.image, region: m.region, metadata: m.metadata });
    if (this.stopDelayMs > 0) {
      // Fly answers the stop at once; the machine is `stopping` until its exit lands.
      m.state = 'stopping';
      setTimeout(() => {
        if (m.state !== 'stopping') return;
        m.state = 'stopped';
        this.event(id, 'stopped');
      }, this.stopDelayMs).unref?.();
      return;
    }
    m.state = 'stopped';
    this.event(id, 'stopped');
  }

  /** Tests: the machine stopped on its own (the lease watchdog exited PID 1). */
  async selfStop(app: string, id: string): Promise<void> {
    const m = this.wsMachine(app, id);
    await this.hooks.stopWorkspace?.(app, { id: m.id, state: m.state, image: m.image, region: m.region, metadata: m.metadata });
    m.state = 'stopped';
    this.event(id, 'stopped');
  }

  /** Tests: Fly finishes a held start. */
  async releaseStarting(app: string, id: string): Promise<void> {
    this.holdStarting.delete(id);
    await this.bootWs(app, id);
  }

  async destroyMachine(app: string, id: string): Promise<void> {
    this.guard('destroyMachine', app, { id });
    const a = this.app(app);
    const m = a.machines.find((x) => x.id === id);
    if (!m) return;
    if (m.state === 'started') await this.hooks.stopWorkspace?.(app, { id: m.id, state: m.state, image: m.image, region: m.region, metadata: m.metadata });
    m.state = 'destroyed';
    this.event(id, 'destroyed');
    a.machines = a.machines.filter((x) => x.id !== id);
  }

  async machineEvents(app: string, id: string, limit: number): Promise<MachineEvent[]> {
    this.guard('machineEvents', app, { id, limit });
    // As Fly answers (fixture, 2026-12-15): any other limit is a 400.
    if (!Number.isInteger(limit) || limit <= 0 || limit > FLY_EVENTS_LIMIT) throw new FlyHttpError(400, `Fly: Limit: value must be inside range (0, ${FLY_EVENTS_LIMIT}]`);
    if (this.hideEvents.has(id)) throw new FlyHttpError(404, 'Fly: no events');
    // Fly returns the newest `limit`, newest first.
    const answer = [...(this.events.get(id) ?? [])].reverse().slice(0, limit);
    await this.holdEvents.get(id);
    return answer;
  }

  async replaceMachineFiles(app: string, id: string, files: WorkspaceMachineSpec['files']): Promise<void> {
    this.guard('replaceMachineFiles', app, { id, paths: files.map((f) => f.guestPath) });
    const spec = this.wsSpecs.get(id);
    if (!spec) throw new FlyHttpError(404, 'Fly: machine not found');
    const paths = new Set(files.map((f) => f.guestPath));
    this.wsSpecs.set(id, { ...spec, files: [...spec.files.filter((f) => !paths.has(f.guestPath)), ...files] });
    // Like Fly's update: a running machine restarts on its new config.
    const m = this.wsMachine(app, id);
    if (m.state === 'started') {
      await this.hooks.stopWorkspace?.(app, { id: m.id, state: m.state, image: m.image, region: m.region, metadata: m.metadata });
      await this.bootWs(app, id);
    }
  }

  async setMetadata(app: string, id: string, key: string, value: string): Promise<void> {
    this.guard('setMetadata', app, { id, key, value });
    this.metadataOf.set(id, { ...(this.metadataOf.get(id) ?? {}), [key]: value });
  }

  async getMetadata(app: string, id: string): Promise<Record<string, string>> {
    this.guard('getMetadata', app, { id });
    return { ...(this.metadataOf.get(id) ?? {}) };
  }

  /** Tests: what the Machines API config holds for a machine (files and env persist there). */
  machineConfig(id: string): WorkspaceMachineSpec | undefined {
    return this.wsSpecs.get(id);
  }

  private volumeDirs = new Map<string, string>();

  private app(name: string): App {
    const app = this.apps.get(name);
    if (!app) throw new Error(`Fly: app ${name} not found`);
    return app;
  }

  private readonly failures = new Map<string, Error[]>();
  /** Getting the app still finds it this many more times after DELETE (Fly answers 202 Accepted). */
  deleteLag = 0;
  private readonly deleting = new Map<string, number>();

  /** Make the next call to `method` throw (an outage, a 412 while the machine restarts). */
  failNext(method: string, error: Error = new Error(`Fly: ${method} failed`)): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), error]);
  }

  private record(method: string, app: string | undefined, args: unknown): void {
    this.calls.push({ method, ...(app ? { app } : {}), args, at: Date.now() });
    const fail = this.failures.get(method)?.shift();
    if (fail) throw fail;
  }

  async getMachineEnv(app: string, id: string): Promise<Record<string, string>> {
    this.record('getMachineEnv', app, { id });
    const machine = this.app(app).machines.find((m) => m.id === id);
    if (!machine) throw new Error('Fly: machine not found');
    return { ...machine.spec.env };
  }

  async whoami() {
    this.record('whoami', undefined, {});
    return { orgs: this.hooks.orgs ?? ['personal', 'sideboard-stack'] };
  }

  async getApp(name: string) {
    this.record('getApp', name, {});
    const lag = this.deleting.get(name);
    if (lag !== undefined) {
      if (lag <= 0) {
        this.deleting.delete(name);
        this.apps.delete(name);
      } else this.deleting.set(name, lag - 1);
    }
    const app = this.apps.get(name);
    return app ? { name, org: app.org, network: app.network } : null;
  }

  async createApp(input: { name: string; org: string; network: string }) {
    this.record('createApp', input.name, input);
    if (this.apps.has(input.name)) throw new Error('Fly: app exists');
    this.apps.set(input.name, { ...input, secretsVersion: 0, secrets: new Map(), volumes: [], machines: [], ips: [] });
  }

  async deleteApp(name: string) {
    this.record('deleteApp', name, {});
    const app = this.apps.get(name);
    for (const m of app?.machines ?? []) this.hooks.stop?.(name, m);
    if (this.deleteLag > 0) this.deleting.set(name, this.deleteLag);
    else this.apps.delete(name);
  }

  async listSecrets(app: string) {
    this.record('listSecrets', app, {});
    return [...this.app(app).secrets.keys()].sort();
  }

  async setSecrets(app: string, values: Record<string, string>) {
    this.record('setSecrets', app, { names: Object.keys(values).sort() });
    this.secretHistory.push({ ...values });
    for (const [k, v] of Object.entries(values)) this.app(app).secrets.set(k, v);
    return ++this.app(app).secretsVersion;
  }

  async unsetSecrets(app: string, names: string[]) {
    this.record('unsetSecrets', app, { names: [...names].sort() });
    for (const n of names) this.app(app).secrets.delete(n);
    return ++this.app(app).secretsVersion;
  }

  async listVolumes(app: string) {
    this.record('listVolumes', app, {});
    return this.app(app).volumes;
  }

  async createVolume(app: string, input: { name: string; region: string; sizeGb: number }) {
    this.record('createVolume', app, input);
    const vol: FlyVolume = { id: `vol_${randomBytes(6).toString('hex')}`, ...input, autoBackupEnabled: false, snapshotRetention: 1 };
    this.app(app).volumes.push(vol);
    return vol;
  }

  async listMachines(app: string) {
    this.record('listMachines', app, {});
    return this.app(app).machines.map(({ spec: _spec, ...m }) => m);
  }

  private envFor(app: string, spec: FlyMachineSpec): Record<string, string> {
    return { ...spec.env, ...Object.fromEntries(this.app(app).secrets) };
  }

  async createMachine(app: string, spec: FlyMachineSpec, minSecretsVersion?: number) {
    this.record('createMachine', app, { ...spec, minSecretsVersion });
    const machine = { id: randomBytes(7).toString('hex'), state: 'started' as FlyMachineState, image: spec.image, region: spec.region, metadata: spec.metadata, spec };
    this.app(app).machines.push(machine);
    const dir = await this.hooks.boot?.(app, machine, this.envFor(app, spec));
    if (dir) this.volumeDirs.set(machine.id, dir);
    const { spec: _s, ...out } = machine;
    return out;
  }

  /** Services set outside this API (flyctl `machine update --port`), by machine id: restartMachine refuses them as FlyHttp does. */
  readonly services = new Map<string, unknown[]>();

  async restartMachine(app: string, id: string, minSecretsVersion?: number, env?: Record<string, string>) {
    this.record('restartMachine', app, { id, minSecretsVersion, ...(env ? { env } : {}) });
    const machine = this.app(app).machines.find((m) => m.id === id);
    if (!machine) throw new Error('Fly: machine not found');
    const services = this.services.get(id) ?? [];
    if (services.length > 0) throw new Error(`Fly: machine ${id} has services; the cloud host must have none. Not restarting it.`);
    if (env) machine.spec = { ...machine.spec, env: { ...machine.spec.env, ...env } };
    this.hooks.stop?.(app, machine);
    const dir = await this.hooks.boot?.(app, machine, this.envFor(app, machine.spec));
    if (dir) this.volumeDirs.set(id, dir);
    machine.state = 'started';
    return `v${++this.versions}`;
  }

  private versions = 0;

  /** The host process on an app's machines exits, as in a crash; each machine's state is left as it was. */
  crashHost(app: string) {
    for (const m of this.apps.get(app)?.machines ?? []) this.hooks.stop?.(app, m);
  }

  /** Images that never come up (`upgrade`): the machine says started and no host runs, as in a crash loop. */
  readonly brokenImages = new Set<string>();

  async stageHost(app: string, id: string, to: HostCode) {
    this.record('stageHost', app, { id, ...to });
  }

  async switchHost(app: string, id: string, to: HostCode) {
    this.record('switchHost', app, { id, ...to });
    return this.runImage(app, id, to);
  }

  async revertHost(app: string, id: string, from: HostCode) {
    this.record('revertHost', app, { id, ...from });
    return this.runImage(app, id, from);
  }

  private async runImage(app: string, id: string, to: HostCode) {
    const machine = this.app(app).machines.find((m) => m.id === id);
    if (!machine) throw new Error('Fly: machine not found');
    machine.image = to.image;
    machine.metadata = { ...machine.metadata, 'sideboard-release': to.release };
    machine.spec = { ...machine.spec, image: to.image, metadata: machine.metadata };
    this.hooks.stop?.(app, machine);
    const dir = this.brokenImages.has(to.image) ? undefined : await this.hooks.boot?.(app, machine, this.envFor(app, machine.spec));
    if (dir) this.volumeDirs.set(id, dir);
    machine.state = 'started';
    return `v${++this.versions}`;
  }

  async waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number, version?: string) {
    this.record('waitMachine', app, { id, state, ...(version ? { version } : {}) });
    // Like Fly's `wait`: block until the machine is in that state, or answer 408.
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const m = this.apps.get(app)?.machines.find((x) => x.id === id);
      if (!m || m.state === state) return;
      if (Date.now() >= deadline) throw new FlyHttpError(408, `Fly GET wait: 408 machine is ${m.state}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async exec(app: string, id: string, cmd: string[]): Promise<FlyExecResult> {
    this.record('exec', app, { id, cmd });
    const state = this.app(app).machines.find((m) => m.id === id)?.state;
    if (state !== 'started') throw new FlyHttpError(412, `Fly POST exec: 412 machine is ${state ?? 'missing'}`);
    const dir = this.volumeDirs.get(id);
    if (cmd[0] === 'cat' && cmd[1]?.startsWith('/data/') && dir) {
      const file = join(dir, cmd[1].slice('/data/'.length));
      if (existsSync(file)) return { stdout: readFileSync(file, 'utf8'), stderr: '', exitCode: 0 };
      return { stdout: '', stderr: 'No such file', exitCode: 1 };
    }
    // `node -e <script> <data dir>`: run for real against the volume (upgrade's running-turns check).
    if (cmd[0]?.endsWith('/node') && cmd[1] === '-e' && cmd[3] === '/data' && dir) return { stdout: execFileSync(process.execPath, ['-e', cmd[2]!, dir], { encoding: 'utf8' }), stderr: '', exitCode: 0 };
    return { stdout: '', stderr: 'unsupported in the fake', exitCode: 127 };
  }

  async listIps(app: string) {
    this.record('listIps', app, {});
    return this.app(app).ips;
  }
}
