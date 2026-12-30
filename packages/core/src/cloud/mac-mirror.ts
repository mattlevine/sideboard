import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exportChatRecord } from '../mirror/chat-record.js';
import type { ChunkResult } from '../mirror/append-only.js';
import { listSessionFiles, sessionRoot, type MirrorHarness } from '../mirror/session-files.js';
import { groupHomeBoardWorktrees } from '../board/home-board.js';
import { normalizeWorktreePath } from '../git/worktree-labels.js';
import { workspaceRowLabel } from '../git/worktree-labels.js';
import { isGlobalRepoPath } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { CONNECTIONS_UNREADABLE, withheldConnectionTokens } from './connection-tokens.js';
import { maskSecrets } from './github/credentials.js';
import { listMac, listProjectId, listProjectName, listWorkspaceId } from './list-ids.js';
import { MacMirrorEnv, writeEnvSent, type EnvTarget } from './mac-mirror-env.js';
import { MacMirrorFiles, type FilesTarget } from './mac-mirror-files.js';
import { idleCopiesAllowed, isKeptOnThisMac, noteProjectsSent, readMirrorSettings, writeMirrorSettings } from './mac-mirror-settings.js';
import type { MirroredWorkspace } from './lead/eligibility.js';
import { MIRROR_CHAT_ID, type GitIdentity, type MirrorCommand, type MirrorProject, type MirrorHave, type MirrorWorkspace } from './mirror-wire.js';

/**
 * The owner Mac's half of the mirror (docs/system/self-hosted-cloud.md §25.7,
 * F12): the list of what is mirrored, then each chat's record and session files
 * as they grow. A pass runs after each catch-up with the cloud host.
 *
 * What goes: open chats of projects the cloud can reach and that are not kept
 * on this Mac, after the person started mirroring. GitHub, Fly and Sprites
 * tokens quoted in a chat or a session are starred out first.
 */

export type MirrorSource = {
  threads(): Thread[];
  projectName(repoPath: string): string;
  /** `owner/name` of a project `reachable` looked at: what the phone matches a cloud workspace to it by. */
  repoSlug?(repoPath: string): string | undefined;
  /** This Mac's project folders: each the cloud reaches is offered for a new chat from the phone (C11). */
  projects?(): string[];
  /** What git commits with in a project folder; null when its config cannot be read. */
  gitIdentity?(repoPath: string): Promise<GitIdentity | null>;
  /** Of these project folders, the ones the cloud host's GitHub App reaches. `check` throws, before anything is asked, once the person changed their mind. */
  reachable(repoPaths: string[], check: () => void): Promise<Set<string>>;
  /** The folder a chat's harness keeps sessions under (its account's). */
  configHome(thread: Thread): string;
  /** The cloud leads this checkout, or may (F11). */
  held?(checkout: string): boolean;
};

export type MirrorProgress = { chats: number; syncedAt: number | null; error: string | null };

/** A checkout with a turn running that the cloud has no copy of, and why, in words for the person. */
export type NotCopied = { path: string; why: string };

export const COPYING_OFF = 'copying your chats to your cloud is off (Settings → Cloud)';
const KEPT = 'its project is kept on this Mac';
const UNREACHED = 'your cloud host’s GitHub App does not reach its repository';

/** A pass stops adding after this much and goes on at the next one. */
const PASS_BYTES = 8 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The list goes again this often even when nothing changed, so a host that lost it gets it back. */
const LIST_EVERY_MS = 60_000;
const RETRY_FAILED_MS = 60_000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
/** A chat as last looked at: it goes again when any of these changed. */
const signatureOf = (thread: Thread) => `${thread.updatedAt}|${thread.status}|${thread.sessionId ?? ''}`;
const masked = <T>(value: T, tokens: readonly string[]): T => JSON.parse(maskSecrets(JSON.stringify(value), tokens)) as T;
/** Byte for byte: a token is ASCII, and stars are as long as what they replace. */
const maskedBytes = (bytes: Buffer, tokens: readonly string[]): Buffer => Buffer.from(maskSecrets(bytes.toString('latin1'), tokens), 'latin1');

type Sent = { signature: string; have: MirrorHave };

/** What the person decided changed under a pass: it ends there, and the next one starts from the new choices. */
class Changed extends Error {}

export class MacMirror {
  private listHash = '';
  /** Each offered project's git name and email, by folder and repo, read again with the list's own beat. */
  private readonly identities = new Map<string, { identity: GitIdentity | null; at: number }>();
  /** What is mirrored and where its checkout is: what the cloud host could continue (F11). */
  private checkouts: MirroredWorkspace[] | null = null;
  private listAt = 0;
  private readonly chats = new Map<string, Sent>();
  /** Each chat as the host last took it whole, record and session. Kept through a lost session, like the files. */
  private readonly whole = new Map<string, string>();
  /** Session files the host turned away, by chat, session and path: not sent again in this run. */
  private readonly refused = new Set<string>();
  /** Chats back from the cloud, whose host copy of the session starts over (F11). */
  private readonly returned = new Set<string>();
  private readonly sizes = new Map<string, number>();
  /** Chats the host would not take, tried again when they change or a minute later. */
  private readonly failed = new Map<string, { signature: string; at: number; why: string }>();
  private running: Promise<void> | null = null;
  /** The chats of the last list sent. */
  private sent = new Set<string>();
  /** A listed chat was archived or deleted: the running pass stops uploading and another starts. */
  private relist = false;
  private readonly env: MacMirrorEnv;
  private readonly files: MacMirrorFiles;
  /** Workspaces whose files the cloud keeps, as of the last list: running ones first. */
  private copied: FilesTarget[] = [];
  private progress: MirrorProgress = { chats: 0, syncedAt: null, error: null };
  /** As of the last pass. */
  private missing: NotCopied[] = [];
  /** Of the pass that is running. */
  private check: () => void = () => {};
  /** Connected tokens starred in what this pass copies (§28). */
  private tokens: string[] = [];

  constructor(
    private readonly opts: {
      dir: () => string;
      /** `check` is called before each frame of the command, and throws to stop it. */
      send: (command: MirrorCommand, check: () => void) => Promise<unknown>;
      source: MirrorSource;
      /** Which cloud host is approved, or null: nothing goes anywhere else. */
      host: () => string | null;
      now?: () => number;
      passBytes?: number;
    },
  ) {
    this.env = new MacMirrorEnv(opts.dir, () => this.now());
    this.files = new MacMirrorFiles(() => join(opts.dir(), 'lead', 'files'));
  }

  /** A new session with the host: ask it again what it holds. */
  reset(): void {
    this.listHash = '';
    this.chats.clear();
    this.sizes.clear();
    this.failed.clear();
    this.env.reset();
    this.files.reset();
  }

  /** The person changed their mind: a running pass ends at its next send, and one with the new choices follows. */
  changed(): Promise<void> {
    this.reset();
    return (this.running ?? Promise.resolve()).then(() => this.pass());
  }

  /** These chats came back from the cloud: their sessions may no longer extend what the host holds. */
  resend(chatIds: readonly string[]): void {
    for (const id of chatIds) {
      this.returned.add(id);
      this.chats.delete(id);
      this.whole.delete(id);
      for (const key of [...this.refused, ...this.sizes.keys()]) if (key.startsWith(`${id}/`)) void (this.refused.delete(key), this.sizes.delete(key));
    }
  }

  /** Whether the list on the host names this chat. */
  lists(chatId: string): boolean {
    return this.sent.has(chatId);
  }

  /** A listed chat was archived or deleted here: the list goes again now, ahead of any upload. */
  left(chatId: string): void {
    if (!this.sent.has(chatId)) return;
    this.relist = true;
    void this.pass();
  }

  /** Kept across a lost session: a cut-off Mac is when the fence needs them. */
  workspaces(): MirroredWorkspace[] | null {
    return this.checkouts;
  }

  /** F11: when the host last held this workspace's files as they were here. */
  filesAt(workspaceId: string): number | null {
    return this.files.at(workspaceId);
  }

  /**
   * §25.3: when the host last held this workspace's files, if it also holds
   * each of these chats of it, record and session, as they are now. Null: not
   * yet, so a message must not start it there.
   */
  idleCopyAt(workspaceId: string, chats: readonly Thread[]): number | null {
    return chats.every((t) => this.whole.get(t.id) === signatureOf(t)) ? this.files.at(workspaceId) : null;
  }

  status(): MirrorProgress {
    return this.progress;
  }

  /** What would stay behind if this Mac dropped now, because it is not copied. */
  notCopied(): NotCopied[] {
    return this.missing;
  }

  /** Of the checkouts with a Claude or Codex turn running, those `why` gives a reason for. */
  private noteMissing(threads: Thread[], why: (thread: Thread) => string | null): void {
    const out = new Map<string, NotCopied>();
    for (const t of threads) {
      if (t.status !== 'running' || (t.agent !== 'claude' && t.agent !== 'codex') || !t.worktreePath || !t.repoPath || isGlobalRepoPath(t.repoPath)) continue;
      const reason = why(t);
      if (reason) out.set(t.worktreePath, { path: t.worktreePath, why: reason });
    }
    this.missing = [...out.values()];
  }

  /** One pass at a time. Never rejects: what went wrong is in `status`. */
  pass(): Promise<void> {
    this.running ??= this.run()
      .catch((err: unknown) => {
        this.reset();
        if (err instanceof Changed) return;
        this.progress = { ...this.progress, error: err instanceof Error ? err.message : String(err) };
      })
      .finally(() => {
        this.running = null;
        if (this.relist) void this.pass();
      });
    return this.running;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async send(command: MirrorCommand): Promise<unknown> {
    this.check();
    return this.opts.send(command, this.check);
  }

  private async run(): Promise<void> {
    this.relist = false;
    const dir = this.opts.dir();
    const settings = readMirrorSettings(dir);
    // With no host, or before the person said yes to this one, nothing is sent.
    const host = this.opts.host();
    if (!host || !settings.toldAt || settings.host !== host) {
      this.noteMissing(host ? this.opts.source.threads() : [], () => COPYING_OFF);
      this.checkouts = [];
      this.files.forget();
      this.whole.clear();
      this.identities.clear();
      this.progress = { chats: 0, syncedAt: null, error: null };
      return;
    }
    if (settings.off) {
      this.identities.clear();
      this.noteMissing(this.opts.source.threads(), () => COPYING_OFF);
      this.checkouts = [];
      this.check = () => {};
      await this.send({ cmd: 'directory', workspaces: [] });
      // Read again: Start or Keep may have been pressed while the delete was on its way.
      const latest = readMirrorSettings(dir);
      if (latest.off) writeMirrorSettings(dir, { v: 1, keep: latest.keep, ...(latest.declined ? { declined: latest.declined } : {}) });
      this.reset();
      this.files.forget();
      this.whole.clear();
      writeEnvSent(dir, []);
      this.files.keep(new Set());
      this.progress = { chats: 0, syncedAt: null, error: null };
      return;
    }
    // Nothing goes that cannot be checked for a connected token (§28).
    const tokens = withheldConnectionTokens(dir);
    if (!tokens) throw new Error(CONNECTIONS_UNREADABLE);
    this.tokens = tokens;
    const chosen = JSON.stringify(settings);
    // Before every send, each chunk included: Keep, Stop and another host end the pass at once.
    this.check = () => {
      if (this.opts.host() !== host || JSON.stringify(readMirrorSettings(dir)) !== chosen) throw new Changed();
    };
    const all = this.opts.source.threads();
    const open = all
      .filter((t) => t.status !== 'archived' && t.repoPath && !isGlobalRepoPath(t.repoPath) && MIRROR_CHAT_ID.test(t.id) && !isKeptOnThisMac(settings, t.repoPath));
    const registered = (this.opts.source.projects?.() ?? []).filter((p) => !isKeptOnThisMac(settings, p));
    const reachable = await this.opts.source.reachable([...new Set([...open.map((t) => t.repoPath), ...registered])], this.check);
    // Running first: a first copy can take many passes, and these are what a dropped Mac would leave.
    const threads = open.filter((t) => reachable.has(t.repoPath)).sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
    this.noteMissing(all, (t) => (isKeptOnThisMac(settings, t.repoPath) ? KEPT : reachable.has(t.repoPath) ? null : UNREACHED));
    // Noted before the names go, so a host that refuses the list cannot keep one from being said.
    this.check();
    const offered = [...new Set([...threads.map((t) => t.repoPath), ...registered.filter((p) => reachable.has(p))])];
    noteProjectsSent(dir, offered);
    const targets: EnvTarget[] = [];
    await this.sendList(this.list(threads, targets), await this.offer(offered));
    // Before the chats: a cloud turn needs them from its start (§25.5). A failure holds back no chat.
    const envError = await this.env.send(targets, (command) => this.send(command), (err) => err instanceof Changed);
    // F11: what a takeover continues from.
    this.files.keep(new Set((this.checkouts ?? []).map((c) => c.id)));
    const filesError = await this.files.send(this.copied, (command) => this.send(command), (err) => err instanceof Changed);
    // A chat that left the list was deleted on the host: if it comes back, ask again what is held.
    const listed = new Set(threads.map((t) => t.id));
    this.sent = listed;
    for (const id of this.chats.keys()) if (!listed.has(id)) this.chats.delete(id);
    for (const id of this.whole.keys()) if (!listed.has(id)) this.whole.delete(id);

    for (const id of this.failed.keys()) if (!listed.has(id)) this.failed.delete(id);

    let budget = this.opts.passBytes ?? PASS_BYTES;
    let failures = 0;
    for (const thread of threads) {
      // Several failures in one pass is the connection, not the chats: stop.
      if (budget <= 0 || failures >= 3 || this.relist) break;
      const signature = signatureOf(thread);
      if (this.chats.get(thread.id)?.signature === signature && thread.status !== 'running') continue;
      const failed = this.failed.get(thread.id);
      if (failed?.signature === signature && this.now() - failed.at < RETRY_FAILED_MS) continue;
      // One chat the host will not take does not hold back the others.
      try {
        budget = await this.sendChat(thread, signature, budget);
        this.failed.delete(thread.id);
      } catch (err) {
        if (err instanceof Changed) throw err;
        failures += 1;
        this.chats.delete(thread.id);
        this.whole.delete(thread.id);
        this.failed.set(thread.id, { signature, at: this.now(), why: err instanceof Error ? err.message : String(err) });
      }
    }
    const [first] = this.failed.values();
    this.progress = { chats: threads.length, syncedAt: this.now(), error: first ? `${this.failed.size} could not be sent: ${first.why}` : envError ? `env files: ${envError}` : filesError ? `files: ${filesError}` : null };
  }

  /** Grouped, ordered and named as the Mac's live sidebar is (`listPhoneSidebar`), so the list reads the same with the Mac off. */
  private list(threads: Thread[], targets: EnvTarget[] = []): MirrorWorkspace[] {
    const repos = new Map<string, Thread[]>();
    for (const thread of threads) repos.set(thread.repoPath, [...(repos.get(thread.repoPath) ?? []), thread]);
    const mac = listMac();
    const checkouts: MirroredWorkspace[] = (this.checkouts = []);
    const copied: FilesTarget[] = (this.copied = []);
    // Nothing of an idle workspace's files goes before the person said yes to that.
    const host = this.opts.host();
    const idleToo = host !== null && idleCopiesAllowed(this.opts.dir(), host);
    return [...repos.entries()]
      .sort(([a], [b]) => listProjectName(a).localeCompare(listProjectName(b)))
      .flatMap(([repoPath, of]) => {
        const repo = this.opts.source.repoSlug?.(repoPath);
        return groupHomeBoardWorktrees(of).map((group) => {
          const id = listWorkspaceId(mac.id, repoPath, group[0]!.worktreePath);
          const title = workspaceRowLabel(group).label;
          const path = group[0]!.worktreePath;
          if (path) checkouts.push({ id, path });
          // Its own checkout: a linked worktree is one, the project's main checkout is not.
          const own = path && normalizeWorktreePath(path) !== normalizeWorktreePath(repoPath) ? path : null;
          targets.push({ workspaceId: id, project: listProjectName(repoPath), title, checkout: own, signature: group.map((t) => `${t.updatedAt}|${t.status}`).join(), ...(own && this.opts.source.held?.(own) ? { held: true } : {}) });
          const cloudRuns = group.filter((t) => t.agent === 'claude' || t.agent === 'codex');
          const running = cloudRuns.some((t) => t.status === 'running');
          if (running && own) copied.unshift({ workspaceId: id, checkout: own });
          else if (idleToo && cloudRuns.length && path) {
            const idle = group.map((t) => `${t.updatedAt}|${t.status}`).join();
            copied.push({ workspaceId: id, checkout: own, idle, ...(this.opts.source.held?.(path) ? { hold: true as const } : {}) });
          }
          return {
            id,
            mac: mac.name,
            project: listProjectName(repoPath),
            projectId: listProjectId(repoPath),
            ...(repo ? { repo } : {}),
            title,
            branch: group[0]!.branchName,
            chats: group.map((t) => ({ chatId: t.id, title: t.title?.trim() || 'Untitled', agent: t.agent, status: t.status, waits: Boolean(t.agentBlock), updatedAt: Date.parse(t.updatedAt) || 0 })),
          };
        });
      });
  }

  /** C11: the projects a new cloud chat can be started in. */
  private async offer(repoPaths: string[]): Promise<MirrorProject[]> {
    const out: MirrorProject[] = [];
    const offered = new Set<string>();
    for (const path of repoPaths) {
      const repo = this.opts.source.repoSlug?.(path);
      if (!repo) continue;
      // With the repo: another one in the same folder may commit as someone else.
      const key = `${path}\n${repo}`;
      offered.add(key);
      const identity = await this.identity(key, path);
      out.push({ id: listProjectId(path), name: listProjectName(path), repo, ...(identity && Object.keys(identity).length ? { identity } : {}) });
    }
    for (const key of this.identities.keys()) if (!offered.has(key)) this.identities.delete(key);
    return out;
  }

  /** A config that cannot be read keeps the last answer: it is not the same as none set. */
  private async identity(key: string, path: string): Promise<GitIdentity | null> {
    const held = this.identities.get(key);
    if (held && this.now() - held.at < LIST_EVERY_MS) return held.identity;
    const identity = (await this.opts.source.gitIdentity?.(path)) ?? held?.identity ?? null;
    this.identities.set(key, { identity, at: this.now() });
    return identity;
  }

  private async sendList(workspaces: MirrorWorkspace[], projects: MirrorProject[]): Promise<void> {
    const clean = masked(workspaces, this.tokens);
    const offer = masked(projects, this.tokens);
    const hash = sha(JSON.stringify([clean, offer]));
    if (hash === this.listHash && this.now() - this.listAt < LIST_EVERY_MS) return;
    await this.send({ cmd: 'directory', workspaces: clean, projects: offer });
    this.listHash = hash;
    this.listAt = this.now();
  }

  private async sendChat(thread: Thread, signature: string, budget: number): Promise<number> {
    if (this.returned.has(thread.id)) {
      await this.send({ cmd: 'reset-session', chatId: thread.id });
      this.returned.delete(thread.id);
    }
    const have = this.chats.get(thread.id)?.have ?? ((await this.send({ cmd: 'have', chatId: thread.id })) as MirrorHave);
    const record = masked(exportChatRecord(thread), this.tokens);
    const hashes = record.messages.map((m) => sha(JSON.stringify(m)));
    let from = 0;
    while (from < hashes.length && from < have.messages.length && hashes[from] === have.messages[from]) from += 1;
    const fieldsHash = sha(JSON.stringify(record.fields));
    if (from < hashes.length || hashes.length !== have.messages.length || fieldsHash !== have.fieldsHash) {
      const messages = record.messages.slice(from);
      await this.send({ cmd: 'record', chatId: thread.id, fields: record.fields as Record<string, unknown>, from, messages });
      budget -= JSON.stringify(messages).length;
      have.messages = hashes;
      have.fieldsHash = fieldsHash;
    }
    budget = await this.sendSession(thread, have, budget);
    // Out of budget part way: the signature stays open, so the next pass goes on.
    const all = budget > 0 && !this.relist;
    this.chats.set(thread.id, { signature: all ? signature : '', have });
    // A session file the host did not take leaves its copy short.
    if (all && ![...this.refused].some((key) => key.startsWith(`${thread.id}/${thread.sessionId}/`))) this.whole.set(thread.id, signature);
    else this.whole.delete(thread.id);
    return budget;
  }

  private async sendSession(thread: Thread, have: MirrorHave, budget: number): Promise<number> {
    const harness: MirrorHarness | null = thread.agent === 'claude' || thread.agent === 'codex' ? thread.agent : null;
    const sessionId = thread.sessionId;
    if (!harness || !sessionId || !SESSION_ID.test(sessionId) || !thread.worktreePath) return budget;
    const home = this.opts.source.configHome(thread);
    const root = await sessionRoot(harness, home, thread.worktreePath);
    if (!have.session || have.session.harness !== harness || have.session.sessionId !== sessionId) have.session = { harness, sessionId, files: {} };
    const held = have.session.files;
    for (const file of await listSessionFiles(harness, home, thread.worktreePath, sessionId)) {
      if (budget <= 0 || this.relist) return budget;
      const key = `${thread.id}/${sessionId}/${file.path}`;
      if (this.refused.has(key) || (held[file.path] && this.sizes.get(key) === file.size)) continue;
      const to = { cmd: 'chunk', chatId: thread.id, harness, sessionId, path: file.path } as const;
      // Not sent: an empty piece past what it holds tells the host its copy is short, so it is not resumed there.
      const giveUp = async (end: number) => {
        await this.send({ ...to, offset: end, prefixSha256: sha(Buffer.alloc(0)), data: '', end });
        this.refused.add(key);
      };
      if (file.size > MAX_FILE_BYTES) {
        await giveUp(file.size);
        continue;
      }
      const raw = await readFile(join(root, file.path));
      const bytes = maskedBytes(raw, this.tokens);
      const lines = file.path.endsWith('.jsonl');
      // A line still being written waits for the next pass.
      const end = lines ? bytes.lastIndexOf(0x0a) + 1 : bytes.length;
      let offset = held[file.path]?.size ?? 0;
      if (offset > end || (offset > 0 && sha(bytes.subarray(0, offset)) !== held[file.path]!.sha256)) {
        // The host took it before a connected token in it was starred: its session starts over, starred.
        if (this.tokens.length && offset <= end && sha(maskedBytes(raw, []).subarray(0, offset)) === held[file.path]!.sha256) {
          await this.send({ cmd: 'reset-session', chatId: thread.id });
          have.session = null;
          for (const sent of [...this.sizes.keys()]) if (sent.startsWith(`${thread.id}/`)) this.sizes.delete(sent);
          return this.sendSession(thread, have, budget);
        }
        // Rewritten here, so it is no longer an append: the host keeps what it has.
        await giveUp(end);
        continue;
      }
      while (offset < end || !held[file.path]) {
        let next = Math.min(offset + CHUNK_BYTES, end);
        if (lines && next < end) {
          const cut = bytes.lastIndexOf(0x0a, next - 1) + 1;
          next = cut > offset ? cut : bytes.indexOf(0x0a, offset) + 1;
        }
        const data = bytes.subarray(offset, next);
        const result = (await this.send({ ...to, offset, prefixSha256: sha(bytes.subarray(0, offset)), data: data.toString('base64'), end })) as ChunkResult;
        if (result.status !== 'accepted' && result.status !== 'duplicate') {
          this.refused.add(key);
          break;
        }
        offset = next;
        held[file.path] = { size: offset, sha256: sha(bytes.subarray(0, offset)) };
        budget -= data.length;
        if (budget <= 0 || this.relist) return budget;
      }
      if (offset >= end) this.sizes.set(key, file.size);
    }
    return budget;
  }
}
