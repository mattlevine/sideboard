import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dismissHeld, applyIncoming } from '../../mirror/apply.js';
import type { AuditFn } from '../../mirror/refusal-audit.js';
import { listThreads, readThread } from '../../store/thread-store.js';
import type { Thread } from '../../types/thread.js';
import type { HandbackPackage } from '../handoff-wire.js';
import type { HandbackCommand } from '../handback-wire.js';
import { fenceKey, leadDir } from './fence-file.js';
import { syncThreadBranchFromGit } from '../../threads/sync-branch.js';
import { cloudLinks } from '../cloud-led.js';
import { alignToClone, bornWaits, mirrorIdFor, releaseBornChats } from '../born-return.js';
import { wakeReturnedChat } from '../lead-wake.js';
import { chatsIn } from './eligibility.js';
import { applyReturnedChats, queueReturned, unparkCut } from './handback-chats.js';
import { dropEnv, releaseEnv, stageEnv } from './handback-env.js';
import { applyReturnedFiles, readApplied, type ReturnedFiles } from './handback-files.js';
import { joinApplied, joinRan, readReturns, writeReturn, type AppliedFiles, type ReturnRecord } from './handback-record.js';

/**
 * The Mac taking a workspace back from its cloud
 * (docs/system/self-hosted-cloud.md §25.3, F11). Fetch, apply the files, then
 * the sessions and chats, record what is left to do, and only then say so: the
 * host gives the lead back with that word, so nothing runs here before it is
 * all in. Queued messages, cut-off chats, the Lead's wake and the card follow
 * the host's yes, from the record, also when that answer is lost. Any step that
 * fails leaves the cloud leading, to be tried again.
 */

export type HandbackIO = {
  dir: () => string;
  /** Send inside the owner session and wait for an answer of one of `types`. */
  request: (command: HandbackCommand, types: string[], timeoutMs: number) => Promise<Record<string, unknown>>;
  configHome: (thread: Thread) => string;
  /** A chat of this checkout has a turn running here. */
  turnRunning: (path: string) => boolean;
  audit: AuditFn;
  changed: () => void;
  /** These chats came back: their copies on the host start over (mac-mirror.ts). */
  returned?: (chatIds: string[]) => void;
  /** Chats that ran in the cloud run here now: what they queued may start. */
  released?: () => void;
};

export type HandbackJob = {
  path: string;
  workspaceId: string;
  epoch: number;
  /** The person kept working here while the cloud also did. */
  kept: boolean;
  since: number | null;
  /** The chats this Mac cut off when the cloud took over. */
  cut?: string[];
  /** Created in the cloud while this Mac was away (born-return.ts): `workspaceId` is the cloud's. */
  born?: true;
  /** With `born`: an orchestration chat (§26.6). No checkout, and `path` is the folder all of those share. */
  chatOnly?: true;
  /** The person asked: turns running in the cloud are stopped. */
  now?: boolean;
  allowHeld?: string[];
};

type ReturnEntry = ReturnRecord<ReturnedCard>;

/** One return per checkout; chats that share a folder but no checkout are each their own. */
const keyOf = (job: HandbackJob): string => (job.chatOnly ? job.workspaceId : fenceKey(job.path));

/** Something of a return the person has to look at, per checkout. */
export type ReturnedCard = {
  path: string;
  workspaceId: string;
  epoch: number;
  note: string;
  paths: string[];
  /** The paths can be released into this checkout. */
  release: boolean;
  /** Nothing has come back yet: it waits for the release. */
  pending: boolean;
  kept: boolean;
  since: number | null;
  /** Of `paths`, env files the cloud changed, held by handback-env.ts. */
  env?: string[];
  /** With `env`: what the card said without it, and whether its other paths can be released. */
  files?: { note: string; release: boolean };
  /** The chats this Mac cut off: a release that brings the work back carries them on. */
  cut?: string[];
  born?: true;
  /** With `born`: the branch the cloud cloned, which here is this checkout's own. */
  ownBranch?: string;
};

const ASK_MS = 30_000;
/** The cloud workspace may have to wake, and then read a large checkout. */
const TAKE_MS = 11 * 60_000;

export class MacHandback {
  private readonly running = new Map<string, Promise<void>>();
  private readonly settling = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, string>();
  private seq = 0;
  /** Cloud-made returns whose tries end without the work: they have no lease to show the reason on (lead-views.ts). */
  private readonly stalled = new Map<string, { path: string; workspaceId: string; why: string; tries: number }>();
  /** One at a time: the session's answers are matched by their kind, not by which question they answer. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly io: HandbackIO) {}

  private get file(): string {
    return join(leadDir(this.io.dir()), 'returned.json');
  }

  cards(): Record<string, ReturnedCard> {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, ReturnedCard>;
    } catch {
      return {};
    }
  }

  private card(key: string, card: ReturnedCard | null): void {
    const all = this.cards();
    if (card) all[key] = card;
    else if (all[key]) delete all[key];
    else return;
    mkdirSync(leadDir(this.io.dir()), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Why a workspace has not come back yet, for its banner. */
  why(path: string): string | undefined {
    return this.waiting.get(fenceKey(path));
  }

  /** The last try ended without the work, and nothing is trying now: the person may keep working here instead. */
  stuck(path: string): boolean {
    const key = fenceKey(path);
    return !this.running.has(key) && this.waiting.has(key) && !this.cards()[key]?.pending;
  }

  /** A try of a cloud-made return that ended before it was offered (born-return.ts). */
  failed(job: HandbackJob, why: string): void {
    const key = keyOf(job);
    if (this.running.has(key)) return;
    this.waiting.set(key, why);
    this.tally(key, job);
    this.io.changed();
  }

  /** The cloud-made returns that keep failing. */
  unfinished(): { path: string; why: string }[] {
    const linked = new Set(Object.values(cloudLinks()).map((link) => link.workspaceId));
    return [...this.stalled.values()].filter((s) => s.tries > 1 && linked.has(s.workspaceId));
  }

  /** One try of a cloud-made return is over. Held for the person, it says so on its card instead. */
  private tally(key: string, job: HandbackJob): void {
    const why = this.waiting.get(key);
    if (!why || this.cards()[key]) return void this.stalled.delete(key);
    // Orchestration chats share one folder, so no chat's banner can take it: it is listed under the chat's name.
    const chatId = job.chatOnly ? Object.entries(cloudLinks()).find(([, link]) => link.workspaceId === job.workspaceId)?.[0] : undefined;
    const path = chatId ? `${job.path}/${job.workspaceId}/${(readThread(chatId)?.title ?? 'Orchestration').replace(/[\\/]+/g, '-')}` : job.path;
    this.stalled.set(key, { path, workspaceId: job.workspaceId, why, tries: (this.stalled.get(key)?.tries ?? 0) + 1 });
  }

  private storePath(workspaceId: string): string {
    return join(leadDir(this.io.dir()), 'files', `${workspaceId}.git`);
  }

  /** One return of a checkout at a time. Never rejects. */
  offer(job: HandbackJob): Promise<void> {
    const key = keyOf(job);
    const prior = this.running.get(key);
    if (prior) return prior;
    const card = this.cards()[key];
    // It waits for the person: fetching it again would change nothing.
    if (card?.pending && card.epoch === job.epoch && !job.now && !job.allowHeld) return Promise.resolve();
    const run: Promise<void> = this.chain
      .then(async () => {
        // The lead came back here since that one: what it left to do is done first.
        const earlier = readReturns<ReturnedCard>(this.io.dir())[key];
        // A cloud-created workspace's record waits for the host's word about that workspace, whoever asks next.
        if (earlier && (earlier.accepted || (!earlier.born && earlier.epoch !== job.epoch))) await this.finish(key);
        await this.take(key, job);
      })
      .catch((err: unknown) => void this.waiting.set(key, err instanceof Error ? err.message : String(err)))
      .finally(() => {
        this.running.delete(key);
        if (job.born) this.tally(key, job);
        this.io.changed();
      });
    this.chain = run;
    this.running.set(key, run);
    return run;
  }

  /** The answer to this very question: one that arrived late for an earlier one is not taken for it. */
  private async ask(command: Omit<HandbackCommand, 'rid'>, type: string, timeoutMs: number): Promise<Record<string, unknown>> {
    const rid = `handback-${process.pid}-${++this.seq}`;
    const reply = await this.io.request({ ...command, rid } as HandbackCommand, [type, 'held'], timeoutMs);
    if (reply.rid !== rid) throw new Error('your cloud’s answer was for an earlier question; trying again');
    return reply;
  }

  private async fetch(job: HandbackJob): Promise<{ name: string; pkg: HandbackPackage } | 'gone' | null> {
    const key = keyOf(job);
    const got = await this.ask({ type: 'lead-take', workspaceId: job.workspaceId, epoch: job.epoch, ...(job.now ? { now: true } : {}) } as HandbackCommand, 'lead-handback', TAKE_MS);
    if (got.state === 'gone') return 'gone';
    // The host still has it to give, so it recorded no earlier word of ours: cloud pages write the chats again.
    if (job.born && (got.state === 'waiting' || got.state === 'ready')) this.unask(key);
    if (got.state === 'waiting') this.waiting.set(key, String(got.why));
    if (got.state !== 'ready') return null;
    const name = String(got.package);
    let text = '';
    for (let part = 0; part < Number(got.parts); part++) {
      const reply = await this.ask({ type: 'lead-part', workspaceId: job.workspaceId, package: name, part } as HandbackCommand, 'lead-handback-part', ASK_MS);
      if (typeof reply.data !== 'string') throw new Error('part of the work did not arrive; trying again');
      text += reply.data;
    }
    const pkg = JSON.parse(text) as HandbackPackage;
    if (pkg?.v !== 1 || !Array.isArray(pkg.chats)) throw new Error('your cloud sent something this Sideboard cannot read');
    return { name, pkg };
  }

  private unask(key: string): void {
    const record = readReturns<ReturnedCard>(this.io.dir())[key];
    if (record?.asked && !record.accepted) writeReturn<ReturnedCard>(this.io.dir(), key, { ...record, asked: undefined });
  }

  private async take(key: string, job: HandbackJob): Promise<void> {
    this.waiting.set(key, 'bringing the work back');
    this.io.changed();
    const fetched = await this.fetch(job);
    // The cloud no longer leads it: the last attempt's word did arrive, and its answer did not.
    if (fetched === 'gone') return this.finish(key);
    if (!fetched) return;
    const { name, pkg } = fetched;
    // Without a checkout only the chat itself matters, and its own status is checked as it is applied.
    const turnRunning = () => !job.chatOnly && this.io.turnRunning(job.path);
    if (turnRunning()) return void this.waiting.set(key, 'a turn is running here');
    // A workspace host from before this sends nothing for it, which must not read as nothing to bring back.
    if (job.born && !pkg.born) return void this.waiting.set(key, 'your cloud did not send the work: update your cloud');
    // Before anything is written: the cloud is not told, and it is tried again.
    const behind = job.born && bornWaits(job.workspaceId, pkg.chats);
    if (behind) return void this.waiting.set(key, behind);
    const cloned = pkg.born === 'no-checkout' ? undefined : pkg.born;
    const ownBranch = cloned?.branch ?? undefined;

    const prior = readReturns<ReturnedCard>(this.io.dir())[key];
    const before = prior?.epoch === job.epoch ? prior : undefined;
    const snapshot = pkg.files?.header.snapshotId ?? null;
    if (cloned && !before?.files) await alignToClone(job.path, cloned.head);
    const files: ReturnedFiles = !pkg.files
      ? (before?.files?.result ?? { status: 'ok', held: [], gitState: false, conflicts: [] })
      : before?.files?.snapshot === snapshot
        ? before.files.result
        : // Applied once already: the checkout holds that snapshot, and the merge goes on from it, not from where the cloud started.
          await applyReturnedFiles({ path: job.path, storePath: this.storePath(job.workspaceId), files: pkg.files, from: before?.files ? null : pkg.from, turnRunning, ...(ownBranch ? { ownBranch } : {}), ...(job.allowHeld ? { allowHeld: job.allowHeld } : {}) });
    const base = { path: job.path, workspaceId: job.workspaceId, epoch: job.epoch, kept: job.kept, since: job.since, ...(job.cut?.length ? { cut: job.cut } : {}), ...(job.born ? { born: job.born, ...(ownBranch ? { ownBranch } : {}) } : {}) };
    if (files.status === 'wait') return void this.waiting.set(key, files.why);
    if (files.status === 'held') {
      // Nothing was written, so nothing moves until the person releases them, all together.
      this.waiting.set(key, 'it waits for you in Needs you');
      return this.card(key, { ...base, note: 'Your cloud committed changes to files that run by themselves on this Mac, so nothing has come back yet. Release them to take the work back.', paths: files.paths, release: true, pending: true });
    }
    const applied: AppliedFiles = joinApplied(before?.files?.result, files);
    const record: ReturnEntry = {
      path: job.path,
      workspaceId: job.workspaceId,
      epoch: job.epoch,
      ...(job.born ? { born: job.born } : {}),
      ...(snapshot ? { files: { snapshot, result: applied } } : before?.files ? { files: before.files } : {}),
      card: null,
      cut: job.cut ?? before?.cut ?? [],
      queued: before?.queued ?? [],
      held: before?.held ?? [],
      ran: before?.ran ?? [],
      chats: before?.chats ?? [],
    };
    // Saved before the chats: a retry never sets the merge base back.
    writeReturn(this.io.dir(), key, record);
    // A branch the cloud's agent made is followed by the checkout, so its chats (and Apply into main) name it too.
    const here = job.chatOnly ? undefined : chatsIn(listThreads(), job.path)[0];
    if (here) await syncThreadBranchFromGit(here.id);

    const chats = await applyReturnedChats({ path: job.path, chats: pkg.chats, ...(job.born ? { born: true } : {}), kept: job.kept, since: job.since, asideDir: join(leadDir(this.io.dir()), 'aside', String(job.epoch)), configHome: this.io.configHome, audit: this.io.audit });
    // Only this package's: what an earlier try saw queued there may have run there since. The saved one serves only `gone`.
    record.queued = chats.queued;
    record.held = chats.held;
    record.ran = joinRan(record.ran, chats.ran);
    record.chats = [...new Set([...record.chats, ...pkg.chats.map((c) => c.chatId)])];
    // Env files are written only on the person's yes: held before the cloud is told, and on the card the record keeps.
    const env = stageEnv(this.io.dir(), job.path, job.workspaceId, pkg.env ?? []);
    record.card = withEnv(cardFor(base, applied, pkg.lost), base, env);
    if (pkg.envError) record.card = withNote(record.card, base, `Your cloud's env files could not be read (${pkg.envError}), so what changed in them stays in the cloud copy.`);
    writeReturn(this.io.dir(), key, record);

    // What can only be finished in the cloud keeps the cloud workspace open for it.
    const keepCloud = applied.status === 'diverged' || applied.gitState || Boolean(pkg.envError);
    // From here the host may have recorded it, whatever reaches this Mac: said first (`handedOver`).
    if (job.born) writeReturn<ReturnedCard>(this.io.dir(), key, { ...record, asked: true });
    const done = await this.ask({ type: 'lead-done', workspaceId: job.workspaceId, package: name, ...(keepCloud ? { keepCloud: true } : {}), ...(job.born && !job.chatOnly ? { mirrorId: mirrorIdFor(job.path) } : {}) } as HandbackCommand, 'lead-handback-done', TAKE_MS);
    if (done.ok !== true) {
      writeReturn(this.io.dir(), key, record);
      return void this.waiting.set(key, 'something moved in your cloud meanwhile; trying again');
    }
    await this.finish(key);
  }

  /**
   * The lead is back here: what the return left to do. Queued messages are
   * said once, so a second finish adds nothing.
   */
  private async finish(key: string): Promise<void> {
    const record = readReturns<ReturnedCard>(this.io.dir())[key];
    this.waiting.delete(key);
    this.stalled.delete(key);
    if (!record) return;
    if (record.born) {
      // Said first: once the links go, this record is all that says what is left to do (`recover`).
      writeReturn<ReturnedCard>(this.io.dir(), key, { ...record, accepted: true });
      // From here they are this Mac's chats, so what is queued for them runs here.
      releaseBornChats(record.workspaceId, record.queued);
    }
    queueReturned(record.queued, record.chats, record.held);
    // Queued once: a finish done again must not queue what has run since.
    if (record.born) writeReturn<ReturnedCard>(this.io.dir(), key, { ...record, accepted: true, queued: [], held: [] });
    // Cut off here, then stopped there: the person's stop is the newer word.
    unparkCut(record.cut.filter((id) => !record.held?.includes(id)));
    // Its Lead hears now: the chat is readable here, and nothing more runs in the cloud.
    for (const one of record.ran) await wakeReturnedChat(one.chatId, one.outcome);
    this.io.returned?.(record.chats);
    this.card(key, record.card);
    writeReturn<ReturnedCard>(this.io.dir(), key, null);
    if (record.born) this.io.released?.();
    this.io.changed();
  }

  /** Cloud-made returns the host had accepted when this Mac stopped, finished: nothing else would find them. */
  async recover(): Promise<void> {
    const left = Object.entries(readReturns(this.io.dir())).filter(([key, record]) => record.accepted && !this.running.has(key));
    await Promise.all(
      left.map(([key]) => {
        const run: Promise<void> = this.chain
          .then(() => this.finish(key))
          .catch((err: unknown) => void this.waiting.set(key, err instanceof Error ? err.message : String(err)))
          .finally(() => void this.running.delete(key));
        this.chain = run;
        this.running.set(key, run);
        return run;
      }),
    );
  }

  /**
   * This Mac leads the checkout again (mac-lead.ts): a return whose answer was
   * lost is finished. Null when nothing is left to do. Rejects when it could not
   * be, so the checkout stays held and it is tried again.
   */
  settle(path: string): Promise<void> | null {
    const key = fenceKey(path);
    const under = this.settling.get(key);
    if (under) return under;
    const trying = this.running.get(key);
    const record = readReturns(this.io.dir())[key];
    // A cloud-created workspace has no lease: that this Mac leads the checkout says nothing about it.
    if (record?.born || (!record && !trying)) return null;
    const run = (trying ?? Promise.resolve())
      .then(() => this.finish(key))
      .catch((err: unknown) => {
        this.waiting.set(key, err instanceof Error ? err.message : String(err));
        throw err;
      })
      .finally(() => {
        this.settling.delete(key);
        this.io.changed();
      });
    this.settling.set(key, run);
    return run;
  }

  /** The person releases held paths into their checkout. */
  async release(path: string): Promise<void> {
    const key = fenceKey(path);
    const card = this.cards()[key];
    if (!card?.release) return;
    if (card.pending) return this.offer({ ...card, path: card.path, allowHeld: card.paths });
    let rest: ReturnedCard | null = card;
    let unwritten = '';
    if (card.env) {
      if (this.io.turnRunning(card.path)) {
        this.card(key, { ...card, note: 'Not released: a turn is running here.' });
        return this.io.changed();
      }
      const got = await releaseEnv(this.io.dir(), card.path, card.workspaceId);
      unwritten = [
        got.changed.length ? `Your ${got.changed.join(', ')} changed after the work came back; the copy Release replaced is kept in ${got.aside}.` : '',
        got.refused.length ? `Not written, yours were kept: ${got.refused.map((r) => `${r.path} (${r.why})`).join(', ')}. Release tries them again.` : '',
      ].filter(Boolean).join(' ');
      rest = withoutEnv(card, unwritten, got.refused.map((r) => r.path));
      this.card(key, rest);
    }
    if (rest?.release) await this.releaseFiles(key, rest, unwritten);
    this.io.changed();
  }

  private async releaseFiles(key: string, card: ReturnedCard, unwritten: string): Promise<void> {
    const applied = readApplied(await applyIncoming(card.path, { storePath: this.storePath(card.workspaceId), peer: 'cloud', allowHeld: card.paths, turnRunning: () => this.io.turnRunning(card.path), ...(card.ownBranch ? { ownBranch: card.ownBranch } : {}) }));
    if (applied.status === 'wait') this.card(key, { ...card, note: `Not released: ${applied.why}` });
    else if (applied.status !== 'ok') this.card(key, { ...card, note: 'The two histories differ now, so these cannot be released. They are still in your cloud’s copy.', release: false });
    else if (applied.held.length) this.card(key, { ...card, paths: applied.held });
    else this.card(key, unwritten ? { ...card, note: unwritten, paths: card.env ?? [], release: Boolean(card.env?.length) } : null);
  }

  /** The person has seen it, or keeps their own version. */
  async dismiss(path: string): Promise<void> {
    const key = fenceKey(path);
    const card = this.cards()[key];
    // One that holds the whole return back cannot be dismissed: it goes when the work comes back.
    if (!card || card.pending) return;
    const held = card.paths.filter((p) => !card.env?.includes(p));
    if (card.env ? card.files?.release : card.release) await dismissHeld(this.storePath(card.workspaceId), held);
    if (card.env) dropEnv(this.io.dir(), card.workspaceId);
    this.card(key, null);
    this.io.changed();
  }
}

const ENV_NOTE = 'Your cloud changed these env files. Release writes them here and keeps the lines that never left this Mac.';

/** The card with the held env files on it. */
function withEnv(card: ReturnedCard | null, base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, env: string[]): ReturnedCard | null {
  if (env.length === 0) return card;
  if (!card) return { ...base, note: ENV_NOTE, paths: env, release: true, pending: false, env };
  return { ...card, note: `${card.note} It also changed env files; Release writes those here.`, paths: [...card.paths, ...env], release: true, env, files: { note: card.note, release: card.release } };
}

/** A card, or a new one, that also says this. */
function withNote(card: ReturnedCard | null, base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, note: string): ReturnedCard {
  return card ? { ...card, note: `${card.note} ${note}` } : { ...base, note, paths: [], release: false, pending: false };
}

/** Once the env files are written: what is left to look at. `left`: env files still held, to try again. */
function withoutEnv({ env, files, ...card }: ReturnedCard, said: string, left: string[]): ReturnedCard | null {
  const paths = card.paths.filter((p) => !env?.includes(p) || left.includes(p));
  const note = [files?.note, said].filter(Boolean).join(' ');
  if (left.length) return { ...card, paths, release: true, note, env: left, ...(files ? { files } : {}) };
  return note ? { ...card, paths, release: files?.release === true, note } : null;
}

function cardFor(base: Pick<ReturnedCard, 'path' | 'workspaceId' | 'epoch' | 'kept' | 'since'>, files: Extract<ReturnedFiles, { status: 'ok' | 'diverged' }>, lost?: string): ReturnedCard | null {
  const card = (note: string, paths: string[] = [], release = false): ReturnedCard => ({ ...base, note, paths, release, pending: false });
  if (lost) return card(`This Mac leads again, but ${lost}, so its work did not come back.`);
  if (files.status === 'diverged') return card(`Both committed. Your cloud’s commits are on ${files.peerBranch}; what it had not committed stays in the cloud workspace.`);
  // The Mac has the conflict markers with no merge in progress, so committing here would commit them.
  if (files.gitState) return card('A merge or rebase stopped in your cloud. Finish it there: do not commit the conflict markers here.', files.held, files.held.length > 0);
  if (files.held.length) return card('Changed in your cloud and held back, because they run by themselves on this Mac.', files.held, true);
  if (files.conflicts.length) return card('Both changed these. Yours stayed; your cloud’s versions are saved under .context/mirror/cloud/.', files.conflicts);
  return null;
}
