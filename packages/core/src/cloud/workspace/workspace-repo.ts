import { fetchLaunchEnv, type HostTarget } from './host-link.js';
import type { AgentSpawner } from './agent-spawner.js';
import type { PlaceEnvFiles } from '../env-files/place.js';
import { waitForGithubTrust } from './github-ca.js';
import { leaveNote } from './leave-note.js';
import { resetCheckout, resetNote } from './reset-checkout.js';
import { cloudBriefing, cloudScripts, type CloudScripts } from './script-sides.js';
import { CloudSetup, type SetupState } from './setup.js';
import type { WorkspaceBoot, WorkspaceEvent } from './wire.js';
import type { WorkspaceStore } from './workspace-store.js';

/**
 * The repo's own settings in a cloud workspace (docs/system/self-hosted-cloud.md
 * §25.4, §25.9, C5): its setup, which scripts run here, and notes for the Mac.
 */

export type WorkspaceRepoDeps = {
  boot: WorkspaceBoot;
  target: HostTarget;
  machineToken: string;
  storeDir: string;
  checkoutDir: string;
  spawner: AgentSpawner;
  baseEnv: Record<string, string>;
  githubTrustDir?: string | undefined;
  setupTimeoutMs?: number | undefined;
  store: WorkspaceStore;
  /** The one that writes the env files, shared with the turns. */
  placeEnvFiles(): PlaceEnvFiles;
  forward(events: WorkspaceEvent[]): void;
  launchEnded(launchId: string): void;
  setupChanged(running: boolean): void;
  archiving(): boolean;
  dead(): boolean;
  now(): number;
  say(line: string): void;
};

export class WorkspaceRepo {
  readonly setup: CloudSetup;

  constructor(private readonly deps: WorkspaceRepoDeps) {
    this.setup = new CloudSetup({
      checkoutDir: deps.checkoutDir,
      storeDir: deps.storeDir,
      spawner: deps.spawner,
      baseEnv: deps.baseEnv,
      name: deps.boot.repo.split('/').pop() || 'workspace',
      launch: () => {
        if (deps.archiving()) return Promise.reject(new Error('archiving'));
        return fetchLaunchEnv(deps.target, deps.machineToken, { workspaceId: deps.boot.workspaceId, chatId: 'setup', harness: 'setup' });
      },
      launchEnded: (launchId) => deps.launchEnded(launchId),
      placeEnvFiles: async (delivery) => void (await deps.placeEnvFiles()('setup', delivery)),
      githubTrust: () => waitForGithubTrust(deps.githubTrustDir, deps.say),
      report: (state: SetupState) => {
        if (deps.dead()) return;
        deps.forward(deps.store.commit(() => ({ events: [['row', { setup: state }]] })));
        deps.setupChanged(state === 'setup-running');
      },
      dead: () => deps.dead(),
      say: deps.say,
      now: deps.now,
      timeoutMs: deps.setupTimeoutMs,
    });
  }

  private get as() {
    return { spawner: this.deps.spawner, checkoutDir: this.deps.checkoutDir, env: this.deps.baseEnv };
  }

  scripts = async (): Promise<CloudScripts> => cloudScripts(await this.setup.settings());

  briefing = async (opts?: { notes: boolean }): Promise<string> => cloudBriefing(await this.scripts(), this.setup.lastRun(), opts?.notes);

  /**
   * A prompt run's reset (reset-checkout.ts), in setup's queue so neither works
   * under the other, with a setup launch's GitHub placeholder and no other key.
   * Resolves with what to tell the agent; throws when the checkout could not be reset.
   * `folder`: a run's files, cleared first (run-folder.ts); `onlyClear`: no reset after.
   */
  reset(gitBase?: string, folder?: { clear: (() => Promise<string[]>) | null; clean: boolean }, onlyClear = false): Promise<string | null> {
    const { deps } = this;
    return this.setup.exclusive(async () => {
      if (deps.archiving()) throw new Error('archiving');
      const laid = (await folder?.clear?.()) ?? [];
      if (onlyClear) return null;
      const launch = await fetchLaunchEnv(deps.target, deps.machineToken, { workspaceId: deps.boot.workspaceId, chatId: 'setup', harness: 'setup' });
      try {
        const github = Object.fromEntries(Object.entries(launch.env).filter(([name]) => name === 'GH_TOKEN' || name === 'GITHUB_TOKEN'));
        const env = { ...deps.baseEnv, ...github, ...(await waitForGithubTrust(deps.githubTrustDir, deps.say)) };
        const answer = await resetCheckout({ spawner: deps.spawner, checkoutDir: deps.checkoutDir, env, gitBase, repo: deps.boot.repo, laid, clean: folder?.clean, now: deps.now() });
        if (!answer.ok) throw new Error(answer.error);
        if (folder?.clean || answer.resetup) this.setup.forget();
        return resetNote(answer);
      } finally {
        deps.launchEnded(launch.launchId);
      }
    });
  }

  leaveNote = (chatId: string, script: string, reason: string): Promise<string> =>
    leaveNote({ store: this.deps.store, as: this.as, branch: this.deps.boot.branch, scripts: this.scripts, forward: this.deps.forward, now: this.deps.now }, chatId, script, reason);
}
