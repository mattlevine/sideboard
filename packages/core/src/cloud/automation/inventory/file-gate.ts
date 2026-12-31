/**
 * The code that decides which files may be listed for a cloud run, whatever
 * proposed them: single existing files under home, not refused by path, within
 * the caps and with no key in them. Only the paths given are looked at; no
 * folder is ever listed.
 */
import { lstatSync, type Stats } from 'node:fs';
import { posix } from 'node:path';
import { SOURCE_BYTES_MAX, STATE_BYTES_MAX } from '../grant.js';
import { namedPathProblem, readNamedFile } from '../named-files.js';
import { RUN_FILES_MAX } from '../run-uses.js';
import { secretPathProblem } from '../secret-paths.js';
import { stateFileProblem } from '../state-file-rule.js';
import { secretContentProblem } from './secret-content.js';

export interface Candidate {
  path: string;
  /** The job reads it. */
  read: boolean;
  /** The job writes it. */
  write: boolean;
  /** An instruction or memory file the Mac's agent loads. */
  instructions: boolean;
  /** The job cannot run without it: the program itself, or code it loads. */
  needed: boolean;
  /** Why it is here, in words. */
  why: string[];
  /** Named to be run, or opened or loaded by followed code. */
  coded?: boolean;
}

export interface GateRules {
  home: string;
  /** Real paths of folders nothing is read from (Sideboard's data folders). */
  privateDirs: readonly string[];
  /** Values held on this Mac as keys. */
  known: readonly string[];
  /** Whether the project's checkout brings the file as it is, so it need not be carried. */
  checkedOut: (path: string) => boolean;
}

export interface ListedFile extends Candidate {
  role: 'source' | 'instructions' | 'state';
  bytes: Buffer;
}

export interface Gated {
  files: ListedFile[];
  /** Left out, in words for the person. */
  left: string[];
  /** Why it cannot be switched on. */
  blockers: string[];
}

/** Sign-in files the shared rule does not name. */
const SIGN_INS = /^(\.my\.cnf|\.s3cfg|\.boto|\.htpasswd|\.vault-token)$/i;

const statOf = (path: string): Stats | null => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/** Whether something other than a folder is there. Looks at this one path only. */
export const isFileThere = (path: string): boolean => {
  const stat = statOf(path);
  return stat !== null && !stat.isDirectory();
};

/** Only seen in passing: nothing says the job needs it, so it goes only when the check says to keep it. */
export const passing = (c: Candidate): boolean => !c.needed && !c.coded && !c.instructions;

/** Needed files first and those only seen in passing last, so a cap drops what matters least. */
const weight = (c: Candidate) => (c.needed ? 0 : passing(c) ? 4 : c.write ? 1 : c.instructions ? 2 : 3);

export function gateFiles(candidates: readonly Candidate[], rules: GateRules): Gated {
  const out: Gated = { files: [], left: [], blockers: [] };
  const bytes = { source: 0, state: 0 };
  let over = 0;
  for (const c of [...candidates].sort((a, b) => weight(a) - weight(b) || a.path.localeCompare(b.path))) {
    const { path } = c;
    const stat = statOf(path);
    if (stat?.isDirectory()) continue;
    if (!stat) {
      if (c.needed) out.blockers.push(`${path} is not there, and the job loads it`);
      else if (c.write) out.left.push(`${path} is not there yet, so it is not listed: what the cloud writes there will not come back`);
      else if (c.read) out.left.push(`${path} is not there`);
      continue;
    }
    const refuse = (why: string) => {
      if (c.needed) out.blockers.push(`${why} The job needs it.`);
      else out.left.push(why);
    };
    // Judged by the path first: a file of keys is never opened.
    const byPath = namedPathProblem(path, rules.home) ?? secretPathProblem(path, rules.home) ?? (SIGN_INS.test(posix.basename(path)) ? `Keys and sign-ins are not sent: ${path}` : null);
    if (byPath) {
      refuse(`${byPath}.`);
      continue;
    }
    if (!c.write && rules.checkedOut(path)) continue;
    let content: Buffer;
    try {
      content = readNamedFile(path, { home: rules.home, role: 'source', maxBytes: SOURCE_BYTES_MAX, privateDirs: rules.privateDirs }).bytes;
    } catch (err) {
      refuse(`${err instanceof Error ? err.message : String(err)}.`);
      continue;
    }
    const secret = secretContentProblem(content, rules.known, path);
    if (secret) {
      refuse(`${path} holds what looks like ${secret}, so it is not sent.`);
      continue;
    }
    let role: ListedFile['role'] = c.instructions ? 'instructions' : 'source';
    if (c.write) {
      const data = !c.needed && !c.instructions && !(stat.mode & 0o111) && stateFileProblem(path, content) === null;
      if (data) role = 'state';
      else if (c.read || c.needed) out.left.push(`${path} is read-only in your cloud: only data files come back`);
      else {
        out.left.push(`${path} is not sent: the job only writes it, and only data files come back`);
        continue;
      }
    }
    const kind = role === 'state' ? 'state' : 'source';
    const max = kind === 'state' ? STATE_BYTES_MAX : SOURCE_BYTES_MAX;
    if (out.files.length >= RUN_FILES_MAX || bytes[kind] + content.length > max) {
      over += 1;
      refuse(`${path} is over what one run may carry.`);
      continue;
    }
    bytes[kind] += content.length;
    out.files.push({ ...c, role, bytes: content });
  }
  if (over) out.blockers.push(`It uses more than a run may carry (${RUN_FILES_MAX} files, ${SOURCE_BYTES_MAX / 1024 / 1024} MB read, ${STATE_BYTES_MAX / 1024 / 1024} MB written)`);
  out.files.sort((a, b) => posix.dirname(a.path).localeCompare(posix.dirname(b.path)) || a.path.localeCompare(b.path));
  return out;
}
