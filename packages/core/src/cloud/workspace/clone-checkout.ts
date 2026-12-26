import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentSpawner } from './agent-spawner.js';
import { cloneArgv, needsClone } from './checkout.js';
import { waitForGithubTrust } from './github-ca.js';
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

/** `cloned` or `failed`; null when the volume already has its checkout, or the host stopped meanwhile. */
export async function cloneCheckout(deps: CloneDeps): Promise<'cloned' | 'failed' | null> {
  const { boot, checkoutDir } = deps;
  if (!boot.repo || !needsClone(checkoutDir)) return null;
  /** The clone's own messages, kept on the volume beside the store. */
  const note = (line: string) => {
    if (deps.stopped()) return;
    appendFileSync(join(deps.storeDir, 'setup.log'), `${new Date(deps.now()).toISOString()} ${line.slice(0, 2000)}\n`, { mode: 0o600 });
  };
  let launchId: string | null = null;
  let outcome: 'cloned' | 'failed' = 'failed';
  try {
    const launch = await fetchLaunchEnv(deps.target, deps.machineToken, { workspaceId: boot.workspaceId, chatId: 'setup', harness: 'setup' });
    launchId = launch.launchId;
    const proc = deps.spawner.spawn({
      // A takeover's branch may not be on GitHub yet: the default one, and the handoff moves to it.
      argv: cloneArgv({ repo: boot.repo, branch: boot.handoff ? '' : boot.branch, checkoutDir, ...(deps.gitBase ? { gitBase: deps.gitBase } : {}) }),
      env: { ...(deps.baseEnv ?? {}), ...launch.env, ...(await waitForGithubTrust(deps.githubTrustDir, deps.say)), GIT_TERMINAL_PROMPT: '0' },
      // Not the store (0700 sideboard): the agent clones from the volume's root.
      cwd: dirname(checkoutDir),
    });
    createInterface({ input: proc.stderr }).on('line', note);
    proc.stdout.resume();
    outcome = (await proc.exit) === 0 ? 'cloned' : 'failed';
  } catch (err) {
    note(`Could not clone: ${(err as Error).message}`);
  } finally {
    if (launchId) deps.launchEnded(launchId);
  }
  return deps.stopped() ? null : outcome;
}
