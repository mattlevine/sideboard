import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { watch } from 'chokidar';
import { resolveGithubRepoSlug } from '../git/worktree.js';
import { formatRemotePrompt } from '../remote/phone-turn.js';
import { loadAppSettings } from '../store/app-settings.js';
import { isGlobalRepoPath } from '../store/global-workspace.js';
import { resolveAccountForThread, systemConfigDir } from '../store/managed-accounts.js';
import { asPerson, recordPersonSend } from '../store/person-send.js';
import { threadsDir } from '../store/paths.js';
import { isThreadRecordFile, listThreads, readThread } from '../store/thread-store.js';
import { isRemovedWorkspace, listWorkspaces, sameWorkspacePath } from '../store/workspaces.js';
import type { Thread } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { limitSeenWorkspaces, type SpritesMacDeps } from './cli/sprites-mac.js';
import { leadHold } from './lead/fence-file.js';
import { macLead } from './lead/mac-lead-wiring.js';
import type { LeadView } from './lead/mac-lead-types.js';
import { sendMirrorCommand } from './client/mirror-client.js';
import type { GithubView } from './github/app.js';
import { cloudLink } from './cloud-led.js';
import { bornReturns } from './born-return.js';
import { handedOver } from './lead/handback-record.js';
import { macCloudLed } from './cloud-led-mac.js';
import { readGitIdentity } from './git-identity.js';
import { MacQueue } from './mac-queue.js';
import { MacCloudRepo } from './mac-repo.js';
import { MacMirror, type MirrorSource } from './mac-mirror.js';
import { leftOutLine } from './env-files/wire.js';
import { readEnvSent } from './mac-mirror-env.js';
import { allowIdleCopies, claimCopyingNotice, clearCopyingNotice, copyingNotice, copyingUndecided, idleCopiesAllowed, idleCopiesUndecided, isKeptOnThisMac, markProjectsSeen, readMirrorSettings, setKeptOnThisMac, startMirroring, stopMirroring, unseenProjects } from './mac-mirror-settings.js';
import { readMacCloudState } from './mac-state.js';

/** The mirror as the desktop runs it (docs/system/self-hosted-cloud.md §25.7, F12): this Mac's chats, projects and accounts. */

const REACH_KNOWN_MS = 10 * 60_000;
const REACH_RETRY_MS = 60_000;

/**
 * Which repos the host last confirmed, kept across restarts: GitHub being
 * unreachable confirms nothing, and must not drop a project (and so delete its
 * copy on the host).
 */
function reachFile(dir: () => string) {
  const path = () => join(dir(), 'mirror-reach.json');
  return {
    load: (): string[] => {
      try {
        return (JSON.parse(readFileSync(path(), 'utf8')) as string[]).filter((s) => typeof s === 'string');
      } catch {
        return [];
      }
    },
    save: (slugs: string[]) => {
      mkdirSync(dir(), { recursive: true, mode: 0o700 });
      writeFileSync(path(), `${JSON.stringify(slugs)}\n`, { mode: 0o600 });
    },
  };
}

export function macMirrorSource(client: () => CloudClient | null, dir: () => string) {
  const known = new Map<string, { ok: boolean; at: number }>();
  const file = reachFile(dir);
  let loaded = false;
  const load = () => {
    if (!loaded) for (const slug of file.load()) known.set(slug, { ok: true, at: 0 });
    loaded = true;
  };
  const slugOf = (repoPath: string) => resolveGithubRepoSlug(repoPath).catch(() => null);
  const found = new Map<string, string>();
  const source: MirrorSource = {
    // A project removed from the sidebar is not on the live list either.
    // A chat the cloud runs is the cloud's to show (cloud-led.ts): a copy of it would list it twice.
    threads: () => listThreads().filter((t) => !isRemovedWorkspace(t.repoPath) && !cloudLink(t.id)),
    held: (checkout) => leadHold(checkout, dir()) !== null,
    repoSlug: (repoPath) => found.get(repoPath),
    projects: () => listWorkspaces().filter((w) => !isGlobalRepoPath(w.path) && !isRemovedWorkspace(w.path)).map((w) => w.path),
    gitIdentity: readGitIdentity,
    projectName: (repoPath) => listWorkspaces().find((w) => sameWorkspacePath(w.path, repoPath))?.name ?? basename(repoPath),
    reachable: async (repoPaths, check) => {
      load();
      const slugs = new Map<string, string>();
      for (const repoPath of repoPaths) {
        const slug = await slugOf(repoPath);
        if (slug) slugs.set(repoPath, slug);
        if (slug) found.set(repoPath, slug);
      }
      const stale = [...new Set([...slugs.values()].map((s) => s.toLowerCase()))].filter((slug) => {
        const row = known.get(slug);
        return !row || Date.now() - row.at > (row.ok ? REACH_KNOWN_MS : REACH_RETRY_MS);
      });
      const c = client();
      for (let at = 0; c?.role && at < stale.length; at += 20) {
        const ask = stale.slice(at, at + 20);
        // The names of these repos go up now: not after the person chose otherwise.
        check();
        const view = (await c.request({ type: 'status', githubCheck: ask }, ['status'], 30_000)).github as GithubView | undefined;
        const installed = new Set((view?.checked ?? []).map((r) => r.toLowerCase()));
        const missing = new Set((view?.missing ?? []).map((gap) => gap.repo.toLowerCase()));
        // Neither installed nor missing: GitHub did not answer, so what was known stands.
        for (const slug of ask) known.set(slug, { ok: installed.has(slug) || (!missing.has(slug) && known.get(slug)?.ok === true), at: Date.now() });
        file.save([...known].filter(([, row]) => row.ok).map(([slug]) => slug));
      }
      return new Set([...slugs].filter(([, slug]) => known.get(slug.toLowerCase())?.ok).map(([repoPath]) => repoPath));
    },
    configHome: (thread) => {
      const account = resolveAccountForThread(thread, loadAppSettings().accounts);
      if (account) return account.configDir;
      if (thread.agent === 'codex') return process.env.CODEX_HOME?.trim() || systemConfigDir('codex');
      return process.env.CLAUDE_CONFIG_DIR?.trim() || systemConfigDir('claude');
    },
  };
  return {
    ...source,
    /** For the card, asking nothing: has the project a GitHub remote, and has the host said its App reaches it. */
    reach: async (repoPath: string): Promise<{ github: boolean; reached: boolean }> => {
      load();
      const slug = await slugOf(repoPath);
      return { github: slug !== null, reached: slug !== null && known.get(slug.toLowerCase())?.ok === true };
    },
  };
}

/** Tells `mirror` of a listed chat archived or deleted, by whichever process did it. Returns the unwatch. */
export function watchLeftChats(mirror: Pick<MacMirror, 'lists' | 'left'>): () => void {
  const watcher = watch(threadsDir(), { ignoreInitial: true, depth: 0 });
  const on = (path: string) => {
    if (!isThreadRecordFile(path)) return;
    const id = basename(path, '.json');
    // Only a chat on the list is read: thread files are rewritten all through a turn.
    if (!mirror.lists(id)) return;
    const thread = readThread(id);
    if (!thread || thread.status === 'archived') mirror.left(id);
  };
  watcher.on('add', on).on('change', on).on('unlink', on).on('error', () => undefined);
  return () => void watcher.close();
}

export type CloudMirrorChange = {
  start?: boolean;
  stop?: boolean;
  keep?: { path: string; kept: boolean };
  /** Projects the person saw named as sent for the first time. */
  seen?: string[];
  /** The person saw that an agent turned copying on. */
  noticed?: boolean;
  /** Their answer to the words about idle workspaces. Start says yes to them too. */
  idle?: boolean;
};

export type CloudMirrorView = {
  /** The person said yes for the approved host. */
  on: boolean;
  /** Turned off, and the host's copy not yet deleted. */
  stopping: boolean;
  /** Idle workspaces' files are copied too, so a message can start one. */
  idle: boolean;
  /** `github`: it has a GitHub remote, so it can be copied. `reached`: the host has said its GitHub App reaches it. */
  projects: { path: string; name: string; kept: boolean; github: boolean; reached: boolean }[];
  /** Projects sent for the first time that the person has not been told of yet. */
  firstSent: { path: string; name: string }[];
  /** C4: per workspace, the env file names that went, and a line for each file or key that was left out. */
  envFiles: { workspaceId: string; project: string; title: string; sent: string[]; left: string[] }[];
  chats: number;
  syncedAt: number | null;
  error: string | null;
};

/** The person's message, sent to their chat as their own follow-up: it waits behind a running turn. */
async function sendAsPerson(thread: Thread, text: string): Promise<void> {
  const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
  recordPersonSend(thread, text, 'phone');
  await asPerson(() => getOrchestrator().send(thread.id, formatRemotePrompt(text), { followUp: 'queue', attachments: [] }));
}

export function macMirror(client: () => CloudClient | null, dir: () => string, changed?: () => void, sprites?: () => SpritesMacDeps) {
  const queue = new MacQueue({ dir, client, send: sendAsPerson, changed });
  const host = () => readMacCloudState(dir()).ownerBound?.entryId ?? null;
  const source = macMirrorSource(client, dir);
  const mirror = new MacMirror({
    dir,
    host,
    source,
    send: (command, check) => {
      const c = client();
      if (!c?.role) return Promise.reject(new Error('your cloud host is not connected'));
      return sendMirrorCommand(c, command, { check });
    },
  });
  const idleAllowed = () => {
    const approved = host();
    return approved !== null && idleCopiesAllowed(dir(), approved);
  };
  let unwatch: (() => void) | null = null;
  /** F11: who leads each mirrored workspace. */
  const lead = macLead({ client, dir, workspaces: () => mirror.workspaces(), filesAt: (id) => mirror.filesAt(id), idleFilesAt: (id, chats) => (idleAllowed() ? mirror.idleCopyAt(id, chats) : 'off'), configHome: source.configHome, returned: (ids) => mirror.resend(ids), changed });
  /** C2: the chats the cloud runs that this Mac shows. */
  const led = macCloudLed({ client, changed, handedOver: (id, gone) => handedOver(dir(), id, gone), returns: bornReturns({ offer: (job) => lead.pickup(job), recover: () => lead.recover(), failed: (job, why) => lead.failed(job, why) }), limit: sprites && ((ids) => limitSeenWorkspaces(dir(), sprites(), ids)) });
  return {
    queue,
    /**
     * The approved host was never told yes or no about copying: without a yes
     * the cloud can continue nothing. `idle`: copying is on, and the person was
     * never asked about idle workspaces (§25.3).
     */
    ask: (): boolean | 'idle' => {
      const approved = host();
      if (approved === null) return false;
      if (copyingUndecided(dir(), approved)) return true;
      return idleCopiesUndecided(dir(), approved) && !copyingNotice(dir(), approved) ? 'idle' : false;
    },
    /** An agent turned copying on, and the person has not seen that said. */
    notice: (): boolean => {
      const approved = host();
      return approved !== null && copyingNotice(dir(), approved);
    },
    claimNotice: (): boolean => claimCopyingNotice(dir()),
    /** The choice was written from outside this object (the Lead's card): act on it and say so now. */
    changedElsewhere: (): void => {
      void mirror.changed();
      changed?.();
    },
    /** F11's word on each checkout, then the running ones that are not copied at all. */
    leadViews(): LeadView[] {
      const views = this.lead.views();
      const said = new Set(views.map((v) => v.path));
      const missing = host() ? mirror.notCopied().filter((v) => !said.has(v.path)) : [];
      return [...views, ...missing.map(({ path, why }) => ({ path, state: 'uncovered' as const, at: null, why }))];
    },
    lead,
    /** C5: notes a cloud agent left for this Mac, and Run setup again (mac-repo.ts). */
    repo: new MacCloudRepo({ dir, client, changed }),
    pass: () => {
      unwatch ??= watchLeftChats(mirror);
      // C10: what the person left while this Mac was away. An older host refuses the question; the next pass asks again.
      void queue.drain().catch(() => undefined);
      void led.pass().catch(() => undefined);
      return mirror.pass();
    },
    stop: () => {
      led.stop();
      unwatch?.();
      unwatch = null;
    },
    reset: () => mirror.reset(),
    view: async (): Promise<CloudMirrorView | null> => {
      const approved = host();
      if (!approved) return null;
      const settings = readMirrorSettings(dir());
      const on = Boolean(settings.toldAt) && settings.host === approved;
      return {
        on: on && !settings.off,
        stopping: on && settings.off === true,
        idle: idleCopiesAllowed(dir(), approved),
        projects: await Promise.all(
          listWorkspaces()
            .filter((w) => !isGlobalRepoPath(w.path))
            .map(async (w) => ({ path: w.path, name: w.name, kept: isKeptOnThisMac(settings, w.path), ...(await source.reach(w.path)) })),
        ),
        firstSent: unseenProjects(dir()).map((path) => ({ path, name: source.projectName(path) })),
        envFiles: (on && !settings.off ? readEnvSent(dir()) : []).filter((r) => r.sent.length || r.left.length).map((r) => ({ ...r, left: r.left.map(leftOutLine) })),
        ...mirror.status(),
      };
    },
    change: (change: CloudMirrorChange): void => {
      const approved = host();
      if (!approved) return;
      if (change.seen) markProjectsSeen(dir(), change.seen);
      if (change.noticed) {
        clearCopyingNotice(dir());
        changed?.();
      }
      if (!change.start && !change.stop && !change.keep && change.idle === undefined) return;
      if (change.keep) setKeptOnThisMac(dir(), change.keep.path, change.keep.kept);
      // The app's button, under the words about idle workspaces too.
      if (change.start) {
        startMirroring(dir(), approved);
        allowIdleCopies(dir(), approved, true);
      }
      if (change.idle !== undefined) allowIdleCopies(dir(), approved, change.idle);
      if (change.stop) stopMirroring(dir(), approved);
      void mirror.changed();
      changed?.();
    },
  };
}
