import { createHash, type Hash } from 'node:crypto';
import { join } from 'node:path';
import { foldedName, type AcceptOptions } from '../../mirror/accept-chunk.js';
import { EMPTY_SHA256, isSafeRelativePath, MAX_CHUNK_BYTES, type ChunkResult, type RefusalReason, type UploadChunk } from '../../mirror/append-only.js';
import { sessionAcceptOptions, type RecordRefusal } from '../../mirror/session-accept.js';
import { assertSessionId, type MirrorHarness } from '../../mirror/session-files.js';
import { hashName, type MirrorFiles } from './host-mirror-store.js';

/**
 * The cloud host's receiving side of a session (docs/system/self-hosted-cloud.md
 * §25.2, F12): `accept-chunk.ts`'s rules over encrypted files. It takes the
 * same paths and records (`sessionAcceptOptions`), and only an append: a chunk
 * whose earlier bytes differ from what is held is refused and nothing is
 * written. The host is the only writer of its copy, so there is no local CLI to
 * race.
 */

/** `parts`: the bytes each part file holds. A part written just before a crash may hold more; the extra is never read. */
type HeldFile = { size: number; sha256: string; parts: number[] };
/** `refused`: files whose last piece was turned away. `ends`: how many bytes the Mac said each file has. */
export type SessionIndex = { harness: MirrorHarness; sessionId: string; files: Record<string, HeldFile>; refused?: string[]; ends?: Record<string, number> };

/**
 * Whether the copy holds less of the conversation than the Mac does: such a
 * copy is not handed to a machine, which would resume it as if it were whole.
 * Only transcripts count. Claude rewrites a subagent's `.meta.json` when it
 * finishes, which the append-only copy refuses and no resume needs.
 */
export function isShort(index: SessionIndex): boolean {
  const transcript = (path: string) => path.endsWith('.jsonl');
  return (index.refused ?? []).some(transcript) || Object.entries(index.ends ?? {}).some(([path, end]) => transcript(path) && (index.files[path]?.size ?? 0) < end);
}

/** A small last part is rewritten with what follows, so a long chat does not become thousands of files. */
const PART_BYTES = 512 * 1024;
/** One chat's session, all files. */
export const MIRROR_SESSION_BYTES = 128 * 1024 * 1024;

const refuse = (reason: RefusalReason, detail?: string, recordType?: string): ChunkResult => ({
  status: 'refused',
  reason,
  ...(detail ? { detail } : {}),
  ...(recordType ? { recordType } : {}),
});

/**
 * What `acceptChunk` refuses of a path on disk, judged on the names held: a
 * folder or file that differs from one only by case or Unicode form, and a file
 * where a folder is (or the other way round).
 */
function clash(path: string, held: string[]): ChunkResult | null {
  const parts = path.split('/');
  for (const other of held) {
    const theirs = other.split('/');
    for (let i = 0; i < Math.min(parts.length, theirs.length); i++) {
      if (foldedName(parts[i]!) !== foldedName(theirs[i]!)) break;
      const here = parts.slice(0, i + 1).join('/');
      if (parts[i] !== theirs[i]) return refuse('case collision', `${here} is ${theirs[i]} here, but for case`);
      const file = i === parts.length - 1;
      if (file !== (i === theirs.length - 1)) return refuse('bad path', `${here} is not a ${file ? 'file' : 'folder'}`);
    }
  }
  return null;
}

const indexName = (chat: string) => `${chat}/session`;
const partName = (chat: string, path: string, n: number) => `${chat}/s/${hashName(path)}.${n}`;

export class SessionCopies {
  /** A running hash per file, so an append does not decrypt what is already there. */
  private readonly hashes = new Map<string, { size: number; hash: Hash }>();

  constructor(
    private readonly files: MirrorFiles,
    private readonly onRefused: (refusal: RecordRefusal) => void,
  ) {}

  index(chat: string): SessionIndex | null {
    return this.files.json<SessionIndex>(indexName(chat));
  }

  /** The bytes held of one file. */
  content(chat: string, path: string, held: HeldFile): Buffer {
    return Buffer.concat(held.parts.map((_, n) => this.part(chat, path, held, n)));
  }

  private part(chat: string, path: string, held: HeldFile, n: number): Buffer {
    return (this.files.read(partName(chat, path, n)) ?? Buffer.alloc(0)).subarray(0, held.parts[n]);
  }

  drop(chat: string): void {
    this.files.remove(indexName(chat));
    this.files.remove(`${chat}/s`);
    for (const key of this.hashes.keys()) if (key.startsWith(`${chat}\n`)) this.hashes.delete(key);
  }

  private hashAt(chat: string, path: string, held: HeldFile): Hash {
    const key = `${chat}\n${path}`;
    const known = this.hashes.get(key);
    if (known?.size === held.size) return known.hash.copy();
    return createHash('sha256').update(this.content(chat, path, held));
  }

  async accept(chat: string, harness: MirrorHarness, sessionId: string, chunk: UploadChunk, end?: number): Promise<ChunkResult> {
    assertSessionId(sessionId);
    const result = await this.append(chat, harness, sessionId, chunk);
    if (sessionAcceptOptions(harness, sessionId).allow(chunk.path)) this.note(chat, harness, sessionId, chunk.path, result.status === 'refused', end);
    return result;
  }

  /** What {@link isShort} reads, kept beside what is held (also when nothing of the session was). */
  private note(chat: string, harness: MirrorHarness, sessionId: string, path: string, refused: boolean, end?: number): void {
    let index = this.index(chat);
    if (index && (index.harness !== harness || index.sessionId !== sessionId)) {
      this.drop(chat);
      index = null;
    }
    index ??= { harness, sessionId, files: {} };
    const before = JSON.stringify([index.refused, index.ends]);
    const turned = [...(index.refused ?? []).filter((p) => p !== path), ...(refused ? [path] : [])];
    if (turned.length) index.refused = turned;
    else delete index.refused;
    if (Number.isSafeInteger(end) && end! >= 0) index.ends = { ...index.ends, [path]: end! };
    if (JSON.stringify([index.refused, index.ends]) !== before) this.files.writeJson(indexName(chat), index);
  }

  private async append(chat: string, harness: MirrorHarness, sessionId: string, chunk: UploadChunk): Promise<ChunkResult> {
    const opts: AcceptOptions = sessionAcceptOptions(harness, sessionId, this.onRefused);
    if (!isSafeRelativePath(chunk.path) || !opts.allow(chunk.path)) return refuse('bad path', chunk.path);
    if (!Number.isSafeInteger(chunk.offset) || chunk.offset < 0 || !/^[0-9a-f]{64}$/.test(chunk.prefixSha256)) return refuse('bad chunk');
    if (chunk.bytes.length > MAX_CHUNK_BYTES) return refuse('too large');

    let index = this.index(chat);
    // Another session (a fresh one after a failed resume): the old copy goes.
    if (index && (index.harness !== harness || index.sessionId !== sessionId)) {
      this.drop(chat);
      index = null;
    }
    index ??= { harness, sessionId, files: {} };

    // The check reads its root only to find rollouts on disk; here the index says what is held.
    const bad = await opts.check({ root: join('/nonexistent', chat), path: chunk.path, offset: chunk.offset, bytes: chunk.bytes });
    if (bad) return refuse(bad.reason, bad.detail, bad.recordType);
    const others = Object.keys(index.files).filter((p) => p !== chunk.path);
    if (harness === 'codex' && others.length > 0) return refuse('second rollout', `this session's rollout is ${others[0]}, not ${chunk.path}`);
    const clashes = clash(chunk.path, others);
    if (clashes) return clashes;

    const held = index.files[chunk.path] ?? { size: 0, sha256: EMPTY_SHA256, parts: [] };
    const isNew = !(chunk.path in index.files);
    if (chunk.offset > held.size) return refuse('gap', `${chunk.path}: have ${held.size}, chunk starts at ${chunk.offset}`);
    const bytes = Buffer.from(chunk.bytes);
    const before = chunk.offset === held.size ? null : this.content(chat, chunk.path, held);
    const prefix = before ? createHash('sha256').update(before.subarray(0, chunk.offset)).digest('hex') : held.sha256;
    if (prefix !== chunk.prefixSha256) return refuse('changed prefix', `${chunk.path}: the first ${chunk.offset} bytes differ`);
    const overlap = before ? Math.min(held.size - chunk.offset, bytes.length) : 0;
    if (before && !bytes.subarray(0, overlap).equals(before.subarray(chunk.offset, chunk.offset + overlap))) {
      return refuse('changed prefix', `${chunk.path}: bytes ${chunk.offset} to ${chunk.offset + overlap} differ`);
    }
    const added = bytes.subarray(overlap);
    if (added.length === 0 && !isNew) return { status: 'duplicate', size: held.size };
    const size = held.size + added.length;
    if (size + others.reduce((sum, p) => sum + index!.files[p]!.size, 0) > MIRROR_SESSION_BYTES) return refuse('too large', `${chunk.path}: this session is past ${MIRROR_SESSION_BYTES} bytes`);

    const hash = this.hashAt(chat, chunk.path, held).update(added);
    const parts = [...held.parts];
    const n = parts.length - 1;
    if (n >= 0 && parts[n]! < PART_BYTES) {
      const merged = Buffer.concat([this.part(chat, chunk.path, held, n), added]);
      this.files.write(partName(chat, chunk.path, n), merged);
      parts[n] = merged.length;
    } else {
      this.files.write(partName(chat, chunk.path, parts.length), added);
      parts.push(added.length);
    }
    index.files[chunk.path] = { size, sha256: hash.copy().digest('hex'), parts };
    this.files.writeJson(indexName(chat), index);
    this.hashes.set(`${chat}\n${chunk.path}`, { size, hash });
    return { status: 'accepted', size };
  }
}
