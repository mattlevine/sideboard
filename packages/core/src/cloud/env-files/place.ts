import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSpawner } from '../workspace/agent-spawner.js';
import { leftOutLine, type EnvDelivery, type LeftOut } from './wire.js';
import { ENV_WRITER } from './writer.js';

/**
 * The workspace's half of the env-file path (docs/system/self-hosted-cloud.md
 * §25.5, C4): before a turn starts, the files that came with its launch are
 * written into the checkout as uid `agent`. What was delivered is remembered
 * in the host's store, which the agent cannot read or write.
 */

/** Resolves with what to tell this chat's agent about what was left out, or null. */
export type PlaceEnvFiles = (chatId: string, delivery: EnvDelivery | undefined) => Promise<string | null>;

type State = { delivered: Record<string, string>; told: Record<string, string> };

export function leftOutNotice(left: LeftOut[]): string {
  return `[Sideboard: the env files in this cloud workspace are copies from the Mac, and some things did not come from it, on purpose: ${left.map(leftOutLine).join('; ')}. Do not look for what is missing or try to recreate it. If a step needs it, say so.]`;
}

/** What was last delivered to this workspace, path to SHA-256. */
export function deliveredEnv(storeDir: string): Record<string, string> {
  try {
    return (JSON.parse(readFileSync(join(storeDir, 'env-files.json'), 'utf8')) as State).delivered ?? {};
  } catch {
    return {};
  }
}

export function envPlacer(opts: { spawner: AgentSpawner; checkoutDir: string; storeDir: string; path: string }): PlaceEnvFiles {
  const file = join(opts.storeDir, 'env-files.json');
  const load = (): State => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as State;
    } catch {
      return { delivered: {}, told: {} };
    }
  };
  const save = (state: State) => {
    writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };

  const run = async (delivery: EnvDelivery, prev: Record<string, string>) => {
    const proc = opts.spawner.spawn({
      argv: [process.execPath, '-e', ENV_WRITER, opts.checkoutDir],
      env: { PATH: opts.path },
      cwd: opts.checkoutDir,
      stdin: JSON.stringify({ files: delivery.files, prev }),
    });
    const chunks: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    proc.stderr.resume();
    const ended = new Promise<void>((r) => void proc.stdout.once('end', r).once('close', r));
    const code = await proc.exit;
    await ended;
    if (code !== 0) throw new Error('the env files could not be written');
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as { state: Record<string, string>; tracked: string[]; refused: string[] };
  };

  const place: PlaceEnvFiles = async (chatId, delivery) => {
    // Not before the clone: a file in an empty checkout would stop it from ever cloning.
    if (!delivery || !existsSync(join(opts.checkoutDir, '.git'))) return null;
    const state = load();
    const done = await run(delivery, state.delivered);
    state.delivered = done.state;
    const left: LeftOut[] = [
      ...delivery.left,
      ...done.tracked.map((f) => ({ file: f, why: 'tracked-there' as const })),
      ...done.refused.map((f) => ({ file: f, why: 'not-a-file' as const })),
    ];
    const mark = createHash('sha256').update(JSON.stringify(left)).digest('hex');
    const tell = left.length > 0 && state.told[chatId] !== mark;
    state.told[chatId] = mark;
    save(state);
    return tell ? leftOutNotice(left) : null;
  };

  // One at a time: two chats of a workspace may start together.
  let last: Promise<unknown> = Promise.resolve();
  return (chatId, delivery) => {
    const next = last.then(() => place(chatId, delivery));
    last = next.catch(() => undefined);
    return next;
  };
}
