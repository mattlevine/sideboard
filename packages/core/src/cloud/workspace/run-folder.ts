/**
 * The workspace host's side of a run's files
 * (docs/system/cloud-automations-prompts.md): it takes `run-files`, has root lay
 * them out (run-folder-root.ts), says where the run's turn starts, and after it
 * gives back the state and what was not found, as `run-return`. It runs as uid
 * `sideboard` and writes nothing outside its own store.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { CloudSpawnDeps } from './cloud-spawn.js';
import type { PromptRunTurns } from './prompt-run.js';
import { RUN_FOLDER_COMMAND, type PromptAutomationRef } from './wire.js';
import { runFolderJob, type RunJobAnswer } from './run-folder-job.js';
import type { CollectedRun, RunJob, RunPlace } from './run-folder-root.js';
import type { RunSys } from './run-folder-sys.js';
import type { WorkspaceRepo } from './workspace-repo.js';
import { parseRunBundle, runDigest, runParts, RUN_PART_CHARS, RUN_PARTS_MAX, type RunBundle, type RunFilesAnswer, type RunReturn, type RunReturnAnswer } from './run-folder-wire.js';

/** How the host reaches root's helper. */
export interface RunFolderOps {
  run(job: RunJob, signal?: AbortSignal): Promise<RunJobAnswer>;
}

/** The image's one sudo rule for it: the job on stdin, one line back. */
export class SudoRunFolder implements RunFolderOps {
  /** `commandEnv`: what the command needs to reach out through this machine's proxy. */
  constructor(
    private readonly log: (line: string) => void = () => {},
    private readonly commandEnv: Record<string, string> = {},
  ) {}

  run(job: RunJob, signal?: AbortSignal): Promise<RunJobAnswer> {
    return new Promise((resolve, reject) => {
      const child = spawn('sudo', ['-n', '--', ...RUN_FOLDER_COMMAND], { stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const stop = () => void child.kill('SIGTERM');
      signal?.addEventListener('abort', stop, { once: true });
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => this.log(`run-folder: ${d.toString().trimEnd().slice(0, 500)}`));
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(job.op === 'command' ? { ...job, env: { ...this.commandEnv, ...job.env } } : job));
      child.once('error', reject);
      child.once('close', () => {
        signal?.removeEventListener('abort', stop);
        try {
          const answer = JSON.parse(Buffer.concat(out).toString('utf8').trim().split('\n').at(-1) ?? '') as { ok: boolean; error?: string } & RunJobAnswer;
          if (answer.ok) resolve(answer);
          else reject(new Error(answer.error));
        } catch {
          reject(new Error('the run folder helper did not answer'));
        }
      });
    });
  }
}

/** Tests: the same jobs, in this process. */
export const directRunFolder = (sys: RunSys): RunFolderOps => ({ run: (job, signal) => runFolderJob(sys, job, signal ?? new AbortController().signal) });

const DIGEST = /^[A-Za-z0-9_-]{20,100}$/;
/** Bundles waiting for their `prompt-run`, and the last one laid. */
const KEPT_BUNDLES = 4;
/** How much of the command's output the agent is told. */
const SAID_CHARS = 20_000;

/** The run the folder was laid for, as the host's store has it. `command`: its record, as soon as it ran. */
type Current = { run: string; place: RunPlace; command?: CollectedRun['command']; collected?: CollectedRun };

export type RunFoldersDeps = {
  storeDir: string;
  /** Unset: this workspace takes no run's files. */
  ops?: RunFolderOps | undefined;
  say(line: string): void;
  /** Whether a run's turn ended well; null while it has none that ended. */
  counted(run: string): boolean | null;
  /** What a run posted to its chat. */
  posted?(run: string): string | null;
  /** The last words of a run's turn (`RunReturn.reply`). */
  reply?(run: string): string | null;
  /** A turn is running or about to: nothing of the agent's is ended. */
  working(): boolean;
  /** Its files are being collected: the machine is not idle. */
  busy(on: boolean): void;
};

export class RunFolders {
  private readonly incoming = new Map<string, (string | undefined)[]>();
  private collecting: Promise<void> = Promise.resolve();
  /** The run being collected, so that one asked for meanwhile is not collected again. */
  private taking: string | null = null;
  private mounted: Promise<void> | null = null;
  private command: AbortController | null = null;

  constructor(private readonly deps: RunFoldersDeps) {}

  private get dir() {
    return join(this.deps.storeDir, 'run-folder');
  }

  private write(name: string, text: string): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, `${name}.tmp`), text, { mode: 0o600 });
    renameSync(join(this.dir, `${name}.tmp`), join(this.dir, name));
  }

  private current(): Current | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, 'current.json'), 'utf8')) as Current;
    } catch {
      return null;
    }
  }

  private ops(): RunFolderOps {
    if (!this.deps.ops) throw new Error('this cloud workspace cannot take a run’s files');
    return this.deps.ops;
  }

  /** One part of a bundle. Null until the last one is in. */
  receive(msg: { run: string; part: number; parts: number; data: string }): RunFilesAnswer | null {
    const { run, part, parts, data } = msg;
    const whole = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n < max;
    if (!this.deps.ops) return { ok: false, error: 'this cloud workspace cannot take a run’s files' };
    if (typeof run !== 'string' || !run || run.length > 200 || !whole(parts - 1, RUN_PARTS_MAX) || !whole(part, parts) || typeof data !== 'string' || data.length > RUN_PART_CHARS) {
      return { ok: false, error: 'not a part of a run’s files' };
    }
    const held = this.incoming.get(run);
    const all = held?.length === parts ? held : Array<string | undefined>(parts).fill(undefined);
    // One run's files at a time: what another left half sent is dropped.
    this.incoming.clear();
    this.incoming.set(run, all);
    all[part] = data;
    if (part !== parts - 1) return null;
    this.incoming.delete(run);
    if (all.some((p) => p === undefined)) return { ok: false, error: 'a part of the run’s files is missing' };
    const text = all.join('');
    if (parseRunBundle(text)?.run !== run) return { ok: false, error: 'not the files of this run' };
    const digest = runDigest(text);
    this.write(`bundle-${digest}.json`, text);
    this.prune();
    return { ok: true, bundle: digest };
  }

  private prune(): void {
    const bundles = readdirSync(this.dir)
      .filter((n) => n.startsWith('bundle-') && n.endsWith('.json'))
      .map((n) => ({ n, at: statSync(join(this.dir, n)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const { n } of bundles.slice(KEPT_BUNDLES)) rmSync(join(this.dir, n), { force: true });
  }

  private bundle(digest: string): { text: string; bundle: RunBundle } | null {
    if (!DIGEST.test(digest)) return null;
    try {
      const text = readFileSync(join(this.dir, `bundle-${digest}.json`), 'utf8');
      const bundle = runDigest(text) === digest ? parseRunBundle(text) : null;
      return bundle && { text, bundle };
    } catch {
      return null;
    }
  }

  /** Whether `prompt-run` names files that are here. */
  holds(run: string, digest: string): boolean {
    return Boolean(this.deps.ops) && this.bundle(digest)?.bundle.run === run;
  }

  /**
   * Before a run's setup: the last run's folder goes, and the checkout is reset
   * when asked. `reset` runs `clear` in setup's queue, so no script is running
   * when the agent's processes are ended.
   */
  async prepare(
    run: { reset: boolean; files?: string | undefined },
    macPath: string | null,
    reset: (folder: { clear: (() => Promise<string[]>) | null; clean: boolean }, onlyClear: boolean) => Promise<string | null>,
  ): Promise<string | null> {
    await this.settled();
    const uses = run.files ? this.bundle(run.files)?.bundle.uses : null;
    if (run.files && !uses) throw new Error('the run’s files are no longer here');
    // A command in the checkout runs only what the reset left: ignored files and setup's stores go too, and setup runs again.
    const inCheckout = (path: string) => macPath !== null && (path === macPath || path.startsWith(`${macPath}/`));
    const clean = Boolean(uses?.command && (inCheckout(uses.command.cwd) || uses.source.some(inCheckout)));
    const clear =
      run.files || this.current() || existsSync(join(this.dir, 'laying'))
        ? async () => {
            const answer = (await this.ops().run({ op: 'clear', ...(clean ? { stores: true } : {}) })) as { laid: string[] };
            rmSync(join(this.dir, 'current.json'), { force: true });
            rmSync(join(this.dir, 'laying'), { force: true });
            this.mounted = null;
            return answer.laid;
          }
        : null;
    return reset({ clear, clean }, !run.reset);
  }

  /** After setup: the files laid out and the approved command run. Resolves with what to tell the agent. */
  async lay(digest: string, boot: { macPath: string | null; sealed: boolean }, env: Record<string, string>, stopped: () => boolean): Promise<string> {
    const taken = this.bundle(digest);
    if (!taken) throw new Error('the run’s files are no longer here');
    // One machine is sealed or open for good, so that nothing one kind left is read by the other.
    if ((taken.bundle.uses.network.mode === 'sealed') !== boot.sealed) throw new Error(`this workspace is ${boot.sealed ? 'sealed' : 'open'} and the run is not`);
    // Kept until a clear: a lay that fails, or a machine that stops in one, leaves folders root's.
    this.write('laying', taken.bundle.run);
    const { place } = (await this.ops().run({ op: 'lay', bundle: taken.text, macPath: boot.macPath })) as { place: RunPlace };
    this.write('current.json', JSON.stringify({ run: place.run, place } satisfies Current));
    this.mounted = Promise.resolve();
    const said = [
      `This run has its files where their Mac has them, with ~ meaning the same. Source and instruction files are read-only; write only to the state files${place.state.length ? ` (${place.state.join(', ')})` : ''}.`,
    ];
    if (boot.sealed) said.push('This run has no web search, web fetch or HTML artifacts.');
    if (place.command) {
      const ran = await this.runCommand(place.command.command, env, stopped);
      // Kept before the turn: the host can take it from a run whose turn never ends.
      this.write('current.json', JSON.stringify({ run: place.run, place, command: ran.record } satisfies Current));
      said.push(ran.said);
    }
    return said.join('\n');
  }

  private async runCommand(command: string, env: Record<string, string>, stopped: () => boolean): Promise<{ record: CollectedRun['command']; said: string }> {
    const abort = (this.command = new AbortController());
    const watch = setInterval(() => stopped() && abort.abort(), 500);
    try {
      const answer = (await this.ops().run({ op: 'command', env }, abort.signal)) as { command: CollectedRun['command'] };
      if (abort.signal.aborted) throw new Error('the automation’s command was stopped');
      const last = answer.command?.attempts.at(-1);
      if (!last) throw new Error('the automation’s command did not run');
      const output = last.output.length > SAID_CHARS ? `…${last.output.slice(-SAID_CHARS)}` : last.output;
      const said = [
        `The automation’s command (${command}) has already run for this run, as its own user, which owns the state files: do not run it again, and do not write them. It ended ${last.status} and printed:`,
        '<command-output>',
        output.trimEnd(),
        '</command-output>',
      ].join('\n');
      return { record: answer.command, said };
    } finally {
      clearInterval(watch);
      this.command = null;
    }
  }

  /** Stop, revoke or shutdown: a command still running is ended. */
  abort(): void {
    this.command?.abort();
  }

  /** Where a turn starts now, mounted again after a restart; null: as before any run. */
  async place(): Promise<RunPlace | null> {
    await this.settled();
    const current = this.current();
    if (!current) return null;
    this.mounted ??= this.ops().run({ op: 'mount' }).then(() => {});
    try {
      await this.mounted;
    } catch (err) {
      this.mounted = null;
      throw new Error(`the run’s files could not be put back: ${(err as Error).message}`);
    }
    return current.place;
  }

  /** The run's turn ended: what it leaves is taken now, before anything else writes. */
  finish(run: string): void {
    const current = this.current();
    if (current?.run !== run || current.collected || this.taking === run) return;
    this.taking = run;
    this.deps.busy(true);
    this.collecting = this.collecting
      .then(async () => {
        const counted = this.deps.counted(run) === true;
        const { collected } = (await this.ops().run({ op: 'collect', counted, end: !this.deps.working() })) as { collected: CollectedRun | null };
        const now = this.current();
        if (!collected || now?.run !== run) return;
        if (collected.problem) this.deps.say(`run state not kept: ${collected.problem}`);
        this.write('current.json', JSON.stringify({ ...now, collected } satisfies Current));
      })
      .catch((err: Error) => this.deps.say(`collecting the run: ${err.message}`))
      .finally(() => {
        // Cleared also after a failure: the next ask tries again. A later run's mark stays.
        if (this.taking === run) this.taking = null;
        this.deps.busy(false);
      });
  }

  settled(): Promise<void> {
    return this.collecting;
  }

  /**
   * `run-return`: what the run leaves, in parts. While its turn still goes, or
   * where the rest could not be read, the command's record and what it posted,
   * either or both, and nothing else: a run cut off at its time limit is not asked again.
   */
  async returnPart(run: string, part: number): Promise<RunReturnAnswer> {
    const ended = this.deps.counted(run);
    if (ended !== null) {
      // Asked after a restart, or after a collection that failed.
      this.finish(run);
      await this.settled();
    }
    const current = this.current();
    const mine = current?.run === run ? current : null;
    // A run that never got as far as its files leaves nothing.
    const got = ended === null ? undefined : mine?.collected;
    const command = got?.command ?? mine?.command ?? null;
    const posted = this.deps.posted?.(run);
    // Only a run's own turn keeps a post, so a post says the run is here, with files or without.
    if (ended === null && !command && !posted) return { ok: false, error: 'this run has not ended here' };
    const unread = ended !== null && mine && !got;
    if (unread && !command && !posted) return { ok: false, error: 'what the run left could not be read' };
    const problem = unread ? 'what the run left could not be read' : got?.problem;
    const reply = this.deps.reply?.(run);
    const answer: RunReturn = { v: 2, run, state: got?.state ?? null, command, missing: got?.missing ?? [], ...(problem ? { problem } : {}), ...(posted ? { posted } : {}), ...(reply ? { reply } : {}) };
    const parts = runParts(answer);
    const data = Number.isInteger(part) ? parts[part] : undefined;
    return data === undefined ? { ok: false, error: 'no such part' } : { ok: true, parts: parts.length, data };
  }

  /** The folders of the state files, which Codex's own sandbox has to let it write. */
  static writable(place: RunPlace): string[] {
    return [...new Set(place.state.map((p) => posix.dirname(p)))];
  }
}

/** The steps of a turn that a run's files add (cloud-spawn.ts `CloudSpawnDeps`). */
export function runSteps(input: {
  folders: RunFolders;
  runs: PromptRunTurns;
  repo: Pick<WorkspaceRepo, 'reset'>;
  automation: PromptAutomationRef | undefined;
  gitBase: string | undefined;
}): Pick<CloudSpawnDeps, 'prepare' | 'lay' | 'runPlace'> {
  const { folders, runs, repo, gitBase } = input;
  const boot = { macPath: input.automation?.macPath ?? null, sealed: input.automation?.sealed === true };
  const { macPath } = boot;
  return {
    prepare: (chatId) => runs.prepare(chatId, (run) => folders.prepare({ reset: Boolean(run.reset), files: run.files }, macPath, (folder, onlyClear) => repo.reset(gitBase, folder, onlyClear))),
    lay: (chatId, env, stopped) => runs.lay(chatId, (files) => folders.lay(files, boot, env, stopped)),
    runPlace: () => folders.place(),
  };
}
