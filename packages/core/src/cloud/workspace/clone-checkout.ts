import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { gitIdentity } from '../git-identity.js';
import type { AgentSpawner } from './agent-spawner.js';
import { cloneArgv, needsClone } from './checkout.js';
import { waitForGithubTrust } from './github-ca.js';
import type { ClonedAt } from '../handoff-wire.js';
import { fetchLaunchEnv, type HostTarget } from './host-link.js';
import type { WorkspaceBoot } from './wire.js';

/** A new volume's clone (checkout.ts), run as uid `agent` with a setup launch's env. */

export type CloneDeps = {
  boot: WorkspaceBoot;
  target: HostTarget;
  machineToken: string;
  storeDir: string;
  checkoutDir: string;
  spawner: AgentSpawner;
  baseEnv?: Record<string, string> | undefined;
  githubTrustDir?: string | undefined;
  gitBase?: string | undefined;
  now(): number;
  say(line: string): void;
  stopped(): boolean;
  launchEnded(launchId: string): void;
};

/** Where each store's clone of this start began in setup.log, which keeps earlier ones' lines. */
const began = new Map<string, number>();

const logPath = (storeDir: string) => join(storeDir, 'setup.log');
const clonedPath = (storeDir: string) => join(storeDir, 'cloned.json');

/** Where this volume's clone began, kept where the agent cannot write. Null for a takeover's, and one from an earlier release. */
export function clonedAt(storeDir: string): ClonedAt | null {
  try {
    return JSON.parse(readFileSync(clonedPath(storeDir), 'utf8')) as ClonedAt;
  } catch {
    return null;
  }
}

/** Before any turn runs: what a Mac taking this workspace back counts its commits from (§25.3). */
async function noteCloned(deps: CloneDeps): Promise<void> {
  const { checkoutDir, storeDir } = deps;
  const proc = deps.spawner.spawn({ argv: ['git', '-C', checkoutDir, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], env: deps.baseEnv ?? {}, cwd: dirname(checkoutDir) });
  let out = '';
  proc.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  proc.stderr.resume();
  if ((await proc.exit) !== 0) return;
  const [head, ref] = out.trim().split('\n');
  if (!head || !/^[0-9a-f]{40,64}$/.test(head)) return;
  const at: ClonedAt = { head, branch: ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null };
  writeFileSync(clonedPath(storeDir), `${JSON.stringify(at)}\n`, { mode: 0o600 });
}

/** Why this start's clone failed: git's `fatal:` line, else its last one. Empty when it wrote nothing. */
export function cloneNote(storeDir: string): string {
  const from = began.get(storeDir);
  if (from === undefined) return '';
  try {
    const text = readFileSync(logPath(storeDir)).subarray(from).toString('utf8').trim();
    const lines = text.split('\n').map((l) => l.replace(/^\S+Z /, ''));
    const why = lines.filter((l) => l.startsWith('fatal:')).at(-1) ?? lines.at(-1);
    return why ? `: ${why.slice(0, 250)}` : '';
  } catch {
    return '';
  }
}

/** `cloned` or `failed`; null when the volume already has its checkout, or the host stopped meanwhile. */
export async function cloneCheckout(deps: CloneDeps): Promise<'cloned' | 'failed' | null> {
  const { boot, checkoutDir } = deps;
  began.delete(deps.storeDir);
  if (!boot.repo || !needsClone(checkoutDir)) return null;
  began.set(deps.storeDir, statSync(logPath(deps.storeDir), { throwIfNoEntry: false })?.size ?? 0);
  /** The clone's own messages, kept on the volume beside the store. */
  const note = (line: string) => {
    if (deps.stopped()) return;
    appendFileSync(logPath(deps.storeDir), `${new Date(deps.now()).toISOString()} ${line.slice(0, 2000)}\n`, { mode: 0o600 });
  };
  let launchId: string | null = null;
  let outcome: 'cloned' | 'failed' = 'failed';
  try {
    const launch = await fetchLaunchEnv(deps.target, deps.machineToken, { workspaceId: boot.workspaceId, chatId: 'setup', harness: 'setup', clone: true });
    launchId = launch.launchId;
    const proc = deps.spawner.spawn({
      // A takeover's branch may not be on GitHub yet: the default one, and the handoff moves to it.
      argv: cloneArgv({ repo: boot.repo, branch: boot.handoff ? '' : boot.branch, checkoutDir, identity: gitIdentity(launch.gitIdentity), ...(deps.gitBase ? { gitBase: deps.gitBase } : {}) }),
      env: { ...(deps.baseEnv ?? {}), ...launch.env, ...(await waitForGithubTrust(deps.githubTrustDir, deps.say)), GIT_TERMINAL_PROMPT: '0' },
      // Not the store (0700 sideboard): the agent clones from the volume's root.
      cwd: dirname(checkoutDir),
    });
    createInterface({ input: proc.stderr }).on('line', note);
    proc.stdout.resume();
    outcome = (await proc.exit) === 0 ? 'cloned' : 'failed';
    if (outcome === 'cloned' && !boot.handoff) await noteCloned(deps);
  } catch (err) {
    note(`Could not clone: ${(err as Error).message}`);
  } finally {
    if (launchId) deps.launchEnded(launchId);
  }
  return deps.stopped() ? null : outcome;
}
