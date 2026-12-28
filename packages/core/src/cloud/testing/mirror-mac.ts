import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeProjectDirName } from '../../mirror/session-files.js';
import type { Thread, ThreadMessage } from '../../types/thread.js';
import { sendMirrorCommand } from '../client/mirror-client.js';
import type { CloudClient } from '../client/cloud-client.js';
import { MacMirror, type MirrorSource } from '../mac-mirror.js';
import { startMirroring } from '../mac-mirror-settings.js';
import type { MirrorCommand } from '../mirror-wire.js';

/**
 * A Mac for the mirror tests (F12): chats, checkouts and session files in a
 * temp folder, sent through the real uploader over a real session. Every
 * command it sends is kept, as plain text, for canary searches.
 */

export const userMessage = (text: string): ThreadMessage => ({ role: 'user', text, ts: '2026-12-25T10:00:00.000Z' });
export const agentMessage = (text: string): ThreadMessage => ({ role: 'agent', text, ts: '2026-12-25T10:01:00.000Z' });

/** `stored` and `repoSlug`: the chats of a real store, and each project's GitHub repo, in place of the ones made here. */
export function mirrorMac(client: () => CloudClient, opts: { host?: () => string | null; consent?: boolean; passBytes?: number; stored?: () => Thread[]; repoSlug?: (repoPath: string) => string | undefined; projects?: () => string[]; gitIdentity?: MirrorSource['gitIdentity'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-mac-'));
  const settingsDir = join(dir, 'cloud');
  const configHome = join(dir, 'claude');
  const threads: Thread[] = [];
  const projects = new Map<string, string>();
  const unreachable = new Set<string>();
  const sent: MirrorCommand[] = [];
  /** For a test to act in the middle of a pass. */
  const during: { reaching?: () => void; sent?: (command: MirrorCommand) => void } = {};
  if (opts.consent !== false) startMirroring(settingsDir, 'host-1');
  const mirror = new MacMirror({
    dir: () => settingsDir,
    host: opts.host ?? (() => 'host-1'),
    passBytes: opts.passBytes,
    send: async (command, check) => {
      sent.push(command);
      const result = await sendMirrorCommand(client(), command, { check });
      during.sent?.(command);
      return result;
    },
    source: {
      threads: opts.stored ?? (() => threads),
      projectName: (repo) => projects.get(repo) ?? repo,
      repoSlug: opts.repoSlug,
      projects: opts.projects,
      gitIdentity: opts.gitIdentity,
      reachable: async (repos) => {
        during.reaching?.();
        return new Set(repos.filter((r) => !unreachable.has(r)));
      },
      configHome: () => configHome,
    },
  });
  let n = 0;
  let clock = Date.parse('2026-12-25T10:00:00.000Z');
  const tick = () => new Date((clock += 1000)).toISOString();

  const api = {
    dir,
    settingsDir,
    mirror,
    threads,
    unreachable,
    sent,
    during,
    /** A project folder and its name. */
    project(name: string): string {
      const path = join(dir, 'repos', name);
      mkdirSync(path, { recursive: true });
      projects.set(path, name);
      return path;
    },
    chat(repoPath: string, fields: Partial<Thread> & { title: string }): Thread {
      const id = `chat-${(n += 1)}`;
      const worktreePath = fields.worktreePath ?? join(dir, 'worktrees', id);
      mkdirSync(worktreePath, { recursive: true });
      const thread = {
        id,
        agent: 'claude',
        status: 'idle',
        repoPath,
        worktreePath,
        branchName: `thread/${id}`,
        sessionId: null,
        model: null,
        effort: 'high',
        fast: false,
        planMode: false,
        autonomy: 'default',
        messages: [],
        queue: [],
        attachments: [],
        createdAt: tick(),
        updatedAt: tick(),
        ...fields,
      } as unknown as Thread;
      threads.push(thread);
      return thread;
    },
    say(thread: Thread, ...messages: ThreadMessage[]): void {
      thread.messages = [...thread.messages, ...messages];
      thread.updatedAt = tick();
    },
    touch(thread: Thread): void {
      thread.updatedAt = tick();
    },
    /** Where Claude keeps this chat's session. */
    sessionFile(thread: Thread): string {
      const folder = join(configHome, 'projects', claudeProjectDirName(realpathSync(thread.worktreePath)));
      mkdirSync(folder, { recursive: true });
      return join(folder, `${thread.sessionId}.jsonl`);
    },
    writeSession(thread: Thread, lines: Record<string, unknown>[]): void {
      writeFileSync(api.sessionFile(thread), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
      thread.updatedAt = tick();
    },
    /** One pass, which must not fail. */
    async pass(): Promise<void> {
      await mirror.pass();
      if (mirror.status().error) throw new Error(mirror.status().error!);
    },
    close(): void {
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return api;
}

/** Every file under `root`, joined, as the bytes on disk. */
export function diskBytes(root: string): Buffer {
  if (!statSync(root, { throwIfNoEntry: false })) return Buffer.alloc(0);
  if (!statSync(root).isDirectory()) return readFileSync(root);
  return Buffer.concat(readdirSync(root).map((name) => Buffer.concat([Buffer.from(`\n${name}\n`), diskBytes(join(root, name))])));
}
