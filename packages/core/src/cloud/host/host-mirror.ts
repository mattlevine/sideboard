import { createHash } from 'node:crypto';
import { hasNoCheckout, type WorkspaceKind } from '../workspace/wire.js';
import { acceptEnvFiles } from '../env-files/accept.js';
import type { EnvDelivery, LeftOut } from '../env-files/wire.js';
import { gitIdentity } from '../git-identity.js';
import { refusalAudit, type AuditFn } from '../../mirror/refusal-audit.js';
import { CHAT_RECORD_FIELDS } from '../../mirror/chat-record.js';
import type { ThreadMessage, ThreadStatus } from '../../types/thread.js';
import { isProjectId } from './project-ids.js';
import { MIRROR_CHAT_ID, type MirrorChatEntry, type MirrorCommand, type MirrorHave, type MirrorListPage, type MirrorFilesSet, type GitIdentity, type MirrorProject, type MirrorTranscript, type MirrorWorkspace } from '../mirror-wire.js';
import { transcriptPage } from '../workspace/transcript-page.js';
import { pageItems } from './host-journal.js';
import { isShort, SessionCopies } from './host-mirror-session.js';
import { hashName, type MirrorFiles } from './host-mirror-store.js';

/**
 * The host's copy of the Mac's workspaces and chats (docs/system/self-hosted-cloud.md
 * §25.7, F12): the list, each chat's record, and its session files. The Mac
 * says what is mirrored; a chat its list no longer names is deleted here
 * (archived, deleted, or its project is now kept on this Mac). None of it goes
 * into the journal, which is not encrypted.
 */

const MAX_WORKSPACES = 500;
const MAX_CHATS = 2000;
const MAX_MESSAGES = 20_000;
const STATUSES: ThreadStatus[] = ['idle', 'queued', 'running', 'stopped', 'error', 'broken'];

/** A command the host will not apply; its message goes to the Mac. */
export class MirrorRefusal extends Error {}

type Directory = { workspaces: MirrorWorkspace[]; at: number; projects?: MirrorProject[] };
type Record_ = { fields: Record<string, unknown>; messages: ThreadMessage[] };

const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dirOf = (chatId: string) => `c/${hashName(chatId)}`;

/** A workspace's env files (§25.5), sealed like the rest and deleted when the list no longer names it. */
const envOf = (workspaceId: string) => `e/${hashName(workspaceId)}`;
/** F11: the workspace's files (`set`), and apart from them what is read at every beat (`state`). */
const filesOf = (workspaceId: string) => `f/${hashName(workspaceId)}`;

/** Whether there are files, or why the Mac could not send them. */
export type FilesState = { snapshotId: string | null; why?: string };

/** The Mac's `listProjectId`; a workspace from the phone (C11) or a takeover (host-takeover.ts) may be named by it already. */
const projectIdOf = (project: string) => (isProjectId(project) ? project : hashName(project));

/** Every chat a list names, however long it is: what it leaves out is deleted even when the list is refused. */
function namedChats(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) throw new MirrorRefusal('not a mirror list');
  return new Set(raw.flatMap((w: Partial<MirrorWorkspace>) => (Array.isArray(w?.chats) ? w.chats.flatMap((c: Partial<MirrorChatEntry>) => (typeof c?.chatId === 'string' ? [c.chatId] : [])) : [])));
}

/** The Mac's list, clipped to what a row holds. */
function readDirectory(raw: unknown): MirrorWorkspace[] {
  if (!Array.isArray(raw) || raw.length > MAX_WORKSPACES) throw new MirrorRefusal('not a mirror list');
  let chats = 0;
  return raw.map((w: Partial<MirrorWorkspace>) => {
    const list = Array.isArray(w?.chats) ? w.chats : [];
    chats += list.length;
    if (chats > MAX_CHATS) throw new MirrorRefusal(`more than ${MAX_CHATS} chats`);
    return {
      id: text(w?.id, 64),
      project: text(w?.project),
      projectId: text(w?.projectId, 64),
      ...(typeof w?.repo === 'string' && w.repo ? { repo: text(w.repo) } : {}),
      ...(typeof w?.mac === 'string' && w.mac ? { mac: text(w.mac, 80) } : {}),
      title: text(w?.title),
      branch: text(w?.branch),
      chats: list.flatMap((c: Partial<MirrorChatEntry>) =>
        typeof c?.chatId === 'string' && MIRROR_CHAT_ID.test(c.chatId)
          ? [{ chatId: c.chatId, title: text(c.title), agent: text(c.agent, 20) as MirrorChatEntry['agent'], status: STATUSES.includes(c.status!) ? c.status! : 'idle', waits: c.waits === true, updatedAt: Number(c.updatedAt) || 0 }]
          : [],
      ),
    };
  });
}

/** The Mac's projects, clipped; one with no repo is left out. */
function readProjects(raw: unknown): MirrorProject[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_WORKSPACES).flatMap((p: Partial<MirrorProject>) =>
    typeof p?.id === 'string' && typeof p.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(p.repo)
      ? [{ id: text(p.id, 64), name: text(p.name), repo: p.repo, ...(p.identity ? { identity: gitIdentity(p.identity) } : {}) }]
      : [],
  );
}

export class HostMirror {
  readonly sessions: SessionCopies;
  private known: Directory | null = null;

  constructor(
    readonly files: MirrorFiles,
    private readonly audit: AuditFn,
    private readonly now: () => number,
  ) {
    this.sessions = new SessionCopies(files, refusalAudit(audit));
  }

  directory(): Directory {
    return (this.known ??= this.files.json<Directory>('directory') ?? { workspaces: [], at: 0 });
  }

  private chat(chatId: string): MirrorChatEntry | null {
    for (const w of this.directory().workspaces) {
      const chat = w.chats.find((c) => c.chatId === chatId);
      if (chat) return chat;
    }
    return null;
  }

  private record(chatId: string): Record_ | null {
    return this.files.json<Record_>(`${dirOf(chatId)}/record`);
  }

  private writeDirectory(directory: Directory): void {
    this.files.writeJson('directory', directory, true);
    this.known = directory;
  }

  /** A mirrored project by the Mac's id for it, for a create from the phone (C11). */
  project(id: string): MirrorProject | null {
    return this.directory().projects?.find((p) => p.id === id) ?? null;
  }

  /**
   * What the Mac commits with in the project a new cloud workspace clones, from
   * its last list. Nothing held (kept on this Mac, not reached, none set) is
   * `{}`: the clone then may not make one up.
   */
  identityFor(machine: { project: string; repo: string }): GitIdentity {
    const id = projectIdOf(machine.project);
    const held = this.directory().projects?.find((p) => p.id === id && p.repo.toLowerCase() === machine.repo.toLowerCase());
    return gitIdentity(held?.identity);
  }

  /** For the clone alone (clone-checkout.ts), not for setup run again. In no audit line. */
  launchIdentity(row: { project: string; repo: string; kind?: WorkspaceKind }, req: { harness: string; clone?: unknown }): { gitIdentity?: GitIdentity } {
    return req.harness === 'setup' && req.clone === true && !hasNoCheckout(row.kind) ? { gitIdentity: this.identityFor(row) } : {};
  }

  /** Delete every chat, workspace and project not named: its files, and its row in the list held. */
  private forget(named: Set<string>, workspaceIds: Set<string>, projectIds: Set<string>): void {
    const listed = new Set([...workspaceIds].map(hashName));
    for (const kind of ['e', 'f']) for (const name of this.files.list(kind)) if (!listed.has(name)) this.files.remove(`${kind}/${name}`);
    const keep = new Set([...named].map(hashName));
    for (const name of this.files.list('c')) {
      if (keep.has(name)) continue;
      this.sessions.drop(`c/${name}`);
      this.files.remove(`c/${name}`);
    }
    const held = this.directory();
    const workspaces = held.workspaces.map((w) => ({ ...w, chats: w.chats.filter((c) => named.has(c.chatId)) })).filter((w) => w.chats.length > 0);
    const projects = (held.projects ?? []).filter((p) => projectIds.has(p.id));
    const next = { workspaces, at: held.at, ...(held.projects ? { projects } : {}) };
    if (JSON.stringify(next) !== JSON.stringify(held)) this.writeDirectory(next);
  }

  /** Removals first, whatever becomes of the new list: a full mirror, or a list over the limits, still lets go. */
  private setDirectory(raw: unknown, rawProjects?: unknown): void {
    const chats = namedChats(raw);
    const projects = readProjects(rawProjects);
    this.forget(chats, new Set((raw as Partial<MirrorWorkspace>[]).flatMap((w) => (typeof w?.id === 'string' ? [w.id.slice(0, 64)] : []))), new Set(projects.map((p) => p.id)));
    this.writeDirectory({ workspaces: readDirectory(raw), at: this.now(), projects });
  }

  private have(chatId: string): MirrorHave {
    const record = this.record(chatId);
    const index = this.sessions.index(dirOf(chatId));
    return {
      fieldsHash: record ? sha(record.fields) : null,
      messages: record?.messages.map(sha) ?? [],
      session: index ? { harness: index.harness, sessionId: index.sessionId, files: Object.fromEntries(Object.entries(index.files).map(([p, f]) => [p, { size: f.size, sha256: f.sha256 }])) } : null,
    };
  }

  /** One write from the Mac. Only a chat the list names is stored. */
  async apply(command: MirrorCommand): Promise<unknown> {
    if (command.cmd === 'directory') {
      this.setDirectory(command.workspaces, command.projects);
      return null;
    }
    if (command.cmd === 'env') return this.setEnv(String(command.workspaceId), command.files, command.left);
    if (command.cmd === 'files') return this.setFiles(String(command.workspaceId), command.files, command.why);
    const chatId = String(command.chatId);
    if (!this.chat(chatId)) throw new MirrorRefusal('that chat is not in the mirror list');
    if (command.cmd === 'have') return this.have(chatId);
    if (command.cmd === 'reset-session') return this.sessions.drop(dirOf(chatId));
    if (command.cmd === 'record') {
      const held = this.record(chatId)?.messages ?? [];
      if (!Number.isSafeInteger(command.from) || command.from < 0 || command.from > held.length) throw new MirrorRefusal('the chat record has a gap');
      if (!Array.isArray(command.messages) || command.messages.some((m) => !m || typeof m.text !== 'string')) throw new MirrorRefusal('not a chat record');
      const messages = [...held.slice(0, command.from), ...command.messages];
      if (messages.length > MAX_MESSAGES) throw new MirrorRefusal(`more than ${MAX_MESSAGES} messages`);
      const fields = Object.fromEntries(CHAT_RECORD_FIELDS.flatMap((f) => (command.fields?.[f] === undefined ? [] : [[f, command.fields[f]]])));
      this.files.writeJson(`${dirOf(chatId)}/record`, { fields, messages });
      return null;
    }
    if (command.cmd === 'chunk') {
      if (command.harness !== 'claude' && command.harness !== 'codex') throw new MirrorRefusal('no session files for that agent');
      const chunk = { path: String(command.path), offset: command.offset, bytes: Buffer.from(String(command.data), 'base64'), prefixSha256: String(command.prefixSha256) };
      return this.sessions.accept(dirOf(chatId), command.harness, String(command.sessionId), chunk, command.end);
    }
    throw new MirrorRefusal('unknown mirror command');
  }

  /** C4: the whole set each time. What the filter here would still change is not stored, and is said back. */
  private setEnv(workspaceId: string, files: unknown, left: unknown): { refused: LeftOut[] } {
    if (!this.workspace(workspaceId)) throw new MirrorRefusal('that workspace is not in the mirror list');
    const { delivery, refused } = acceptEnvFiles(files, left);
    this.files.writeJson(envOf(workspaceId), delivery);
    // Counts only: the audit log is not encrypted, and file names say something about the work.
    if (refused.length) this.audit('env-file-refused', { files: refused.length, why: refused[0]!.why });
    return { refused };
  }

  private setFiles(workspaceId: string, files: MirrorFilesSet | null, why: unknown): null {
    if (!this.workspace(workspaceId)) throw new MirrorRefusal('that workspace is not in the mirror list');
    const ok = files === null || (typeof files?.snapshot === 'string' && typeof files.header?.snapshotId === 'string' && (files.commits === null || typeof files.commits === 'string'));
    if (!ok) throw new MirrorRefusal('not a set of files');
    // A set that does not fit leaves none: older files are not passed off as current.
    this.files.remove(filesOf(workspaceId));
    const state: FilesState = files ? { snapshotId: files.header.snapshotId } : { snapshotId: null, why: text(why) };
    try {
      const left = Array.isArray(files?.left) ? files.left.filter((l): l is string => typeof l === 'string').slice(0, 40).map((l) => l.slice(0, 300)) : [];
      if (files) this.files.writeJson(`${filesOf(workspaceId)}/set`, { header: files.header, snapshot: files.snapshot, commits: files.commits, ...(left.length ? { left } : {}), ...(files.identity ? { identity: gitIdentity(files.identity) } : {}) });
      this.files.writeJson(`${filesOf(workspaceId)}/state`, state);
    } catch (err) {
      this.files.remove(filesOf(workspaceId));
      throw new MirrorRefusal(err instanceof Error ? err.message : String(err));
    }
    return null;
  }

  workspace(workspaceId: string): MirrorWorkspace | null {
    return this.directory().workspaces.find((w) => w.id === workspaceId) ?? null;
  }

  filesState(workspaceId: string): FilesState | null {
    return this.files.json<FilesState>(`${filesOf(workspaceId)}/state`);
  }

  filesSet(workspaceId: string): MirrorFilesSet | null {
    return this.files.json<MirrorFilesSet>(`${filesOf(workspaceId)}/set`);
  }

  hasRecord(chatId: string): boolean {
    return this.files.list(dirOf(chatId)).includes('record');
  }

  /** What another machine needs to carry a chat on: its record, and its session files, or none unless all of it is here. */
  handoff(chatId: string): { record: Record_ | null; session: { harness: 'claude' | 'codex'; sessionId: string; files: { path: string; data: string }[] } | null } {
    const record = this.record(chatId);
    const index = this.sessions.index(dirOf(chatId));
    if (!index || (index.harness !== 'claude' && index.harness !== 'codex') || record?.fields.sessionId !== index.sessionId || isShort(index)) return { record, session: null };
    const files = Object.entries(index.files).map(([path, held]) => ({ path, data: this.sessions.content(dirOf(chatId), path, held).toString('base64') }));
    return { record, session: { harness: index.harness, sessionId: index.sessionId, files } };
  }

  /**
   * The env files for a workspace machine: those of the Mac's workspace on the
   * same project, repo and branch. Null when the Mac mirrors no such workspace,
   * so nothing on the machine is written or removed.
   */
  envFor(machine: { project: string; repo: string; branch: string }): EnvDelivery | null {
    const projectId = projectIdOf(machine.project);
    for (const w of this.directory().workspaces) {
      if (w.projectId !== projectId || w.branch !== machine.branch || w.repo?.toLowerCase() !== machine.repo.toLowerCase()) continue;
      const held = this.files.json<EnvDelivery>(envOf(w.id));
      if (held) return held;
    }
    return null;
  }

  /** One page of the list, under the frame caps. */
  list(offset: number, macOnline: boolean): MirrorListPage {
    const { workspaces, at, projects } = this.directory();
    const rows = workspaces.map((w) => ({ ...w, leader: 'mac' as const, macOnline, syncedAt: at }));
    const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
    const page = pageItems(rows.slice(start))[0] ?? [];
    // A device that reads the list has no use for the Mac's name and email.
    const first = start === 0 ? { projects: (projects ?? []).map(({ identity: _, ...p }) => p) } : {};
    return { rows: page, next: start + page.length < rows.length ? start + page.length : null, macOnline, ...first };
  }

  /** One page of a chat, newest first, from the host's copy; null when it is not mirrored. */
  page(chatId: string, before?: number): MirrorTranscript | null {
    const chat = this.chat(chatId);
    if (!chat) return null;
    const { messages, more, from, status } = transcriptPage(this.record(chatId)?.messages ?? [], { status: chat.status, lastError: null }, before);
    return { chatId, title: chat.title, messages, more, from, status };
  }
}
