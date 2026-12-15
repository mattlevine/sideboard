import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FlyHttpError } from '../fly/fly-http.js';
import type { FlyApi, FlyExecResult, FlyMachine, FlyMachineSpec, FlyMachineState, FlyVolume } from '../fly/fly-api.js';

/**
 * A fake Fly for the S1c checks: it keeps apps, secrets (names and values),
 * volumes and machines in memory and records every call in order. A machine
 * "runs" through `boot`, which the test wires to an in-process cloud host
 * with the machine's env plus the app's secrets, as Fly injects them. `exec`
 * reads files from that host's volume, as the exec endpoint would.
 */

export type FlyCall = { method: string; app?: string; args: unknown; at: number };

type App = { name: string; org: string; network: string; secretsVersion: number; secrets: Map<string, string>; volumes: FlyVolume[]; machines: (FlyMachine & { spec: FlyMachineSpec })[]; ips: { address: string; type: string }[] };

export class FakeFly implements FlyApi {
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
    } = {},
  ) {}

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

  async restartMachine(app: string, id: string, minSecretsVersion?: number, env?: Record<string, string>) {
    this.record('restartMachine', app, { id, minSecretsVersion, ...(env ? { env } : {}) });
    const machine = this.app(app).machines.find((m) => m.id === id);
    if (!machine) throw new Error('Fly: machine not found');
    if (env) machine.spec = { ...machine.spec, env: { ...machine.spec.env, ...env } };
    this.hooks.stop?.(app, machine);
    const dir = await this.hooks.boot?.(app, machine, this.envFor(app, machine.spec));
    if (dir) this.volumeDirs.set(id, dir);
    machine.state = 'started';
    return `v${++this.versions}`;
  }

  private versions = 0;

  async waitMachine(app: string, id: string, state: FlyMachineState, _timeoutSeconds: number, version?: string) {
    this.record('waitMachine', app, { id, state, ...(version ? { version } : {}) });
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
    return { stdout: '', stderr: 'unsupported in the fake', exitCode: 127 };
  }

  async listIps(app: string) {
    this.record('listIps', app, {});
    return this.app(app).ips;
  }
}
