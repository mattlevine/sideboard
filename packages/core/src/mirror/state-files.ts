import { isSha } from './git.js';
import type { OpKind } from './types.js';

/**
 * The git state of a stopped merge, rebase, cherry-pick or revert that a
 * snapshot carries (docs/system/self-hosted-cloud.md §25.1). Only these names
 * travel, and each is checked again where it is installed: the file may have
 * been written by the other side, which an agent or a prompt injection drove.
 */

const TOP_LEVEL = [
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'SQUASH_MSG',
  'REBASE_HEAD',
] as const;

const REBASE_MERGE = [
  'head-name',
  'onto',
  'orig-head',
  'stopped-sha',
  'message',
  'author-script',
  'amend',
  'msgnum',
  'end',
  'git-rebase-todo',
  'git-rebase-todo.backup',
  'done',
  'interactive',
  'rewritten-list',
  'rewritten-pending',
  'current-fixups',
  'drop_redundant_commits',
  'keep_redundant_commits',
  'allow_rerere_autoupdate',
  'no-reschedule-failed-exec',
  'reschedule-failed-exec',
  'strategy',
  'strategy_opts',
  'verbose',
  'quiet',
] as const;

export const CARRIED_TOP_LEVEL: readonly string[] = TOP_LEVEL;
export const CARRIED_REBASE_MERGE: readonly string[] = REBASE_MERGE.map((n) => `rebase-merge/${n}`);
export const CARRIED_STATE_FILES: readonly string[] = [...TOP_LEVEL, ...CARRIED_REBASE_MERGE];

/** Directories and files of an operation Sideboard names and does not carry. */
export const UNSUPPORTED_STATE: readonly { name: string; label: string }[] = [
  { name: 'rebase-apply', label: 'a git am or an older rebase in progress' },
  { name: 'BISECT_LOG', label: 'a bisect in progress' },
  { name: 'sequencer', label: 'a multi-commit cherry-pick or revert in progress' },
];

/** A branch name git would accept, by the rules that matter here; the manifest check also asks git. */
export function plausibleBranchRef(name: string): boolean {
  if (!name.startsWith('refs/heads/') || name.length > 255) return false;
  const rest = name.slice('refs/heads/'.length);
  if (!rest || rest.endsWith('/') || rest.endsWith('.') || rest.startsWith('-')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\//.test(rest)) return false;
  return rest.split('/').every((seg) => seg !== '' && !seg.startsWith('.') && !seg.endsWith('.lock'));
}

export function isCarriedStateFile(name: string): boolean {
  return CARRIED_STATE_FILES.includes(name);
}

export function opFromFiles(names: Iterable<string>): OpKind | null {
  const set = new Set(names);
  if ([...set].some((n) => n.startsWith('rebase-merge/')) || set.has('REBASE_HEAD')) return 'rebase';
  if (set.has('MERGE_HEAD')) return 'merge';
  if (set.has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (set.has('REVERT_HEAD')) return 'revert';
  return null;
}

/** What a todo list may hold: lines that change history, never one that runs a command. */
const SAFE_STEPS = new Set(['pick', 'p', 'reword', 'r', 'edit', 'e', 'squash', 's', 'fixup', 'f', 'drop', 'd', 'noop']);

export interface TodoCheck {
  /** The lines that would run a command or do more than replay commits. */
  held: string[];
}

export function checkRebaseTodo(text: string): TodoCheck {
  const held: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const word = line.split(/\s+/, 1)[0] ?? '';
    if (!SAFE_STEPS.has(word)) held.push(line);
  }
  return { held };
}

const AUTHOR_KEYS = new Set(['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE']);

/** `null` when the content is fine to install; otherwise why not. */
export function checkStateFile(name: string, content: Buffer): string | null {
  if (!isCarriedStateFile(name)) return `${name} is not a carried git state file`;
  const text = content.toString('utf8');
  const base = name.replace(/^rebase-merge\//, '');
  switch (base) {
    case 'MERGE_HEAD':
    case 'CHERRY_PICK_HEAD':
    case 'REVERT_HEAD':
    case 'REBASE_HEAD':
    case 'onto':
    case 'orig-head':
    case 'stopped-sha':
    case 'amend': {
      const lines = text.split('\n').filter((l) => l.trim() !== '');
      return lines.length > 0 && lines.every((l) => isSha(l.trim())) ? null : `${name} is not a list of commit ids`;
    }
    case 'head-name':
      return text.trim() === 'detached HEAD' || plausibleBranchRef(text.trim()) ? null : `${name} names something other than a branch`;
    case 'msgnum':
    case 'end':
      return /^\d+\s*$/.test(text) ? null : `${name} is not a number`;
    case 'author-script':
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const m = /^([A-Z_]+)=/.exec(line);
        if (!m || !AUTHOR_KEYS.has(m[1] ?? '')) return `${name} has a line that is not an author setting`;
      }
      return null;
    case 'git-rebase-todo':
    case 'git-rebase-todo.backup': {
      const { held } = checkRebaseTodo(text);
      return held.length ? `${name} has steps that do more than replay commits: ${held.slice(0, 3).join('; ')}` : null;
    }
    case 'strategy':
      // git runs `git-merge-<name>` from PATH for any other name.
      return /^(ort|recursive|resolve|octopus|ours|subtree)?\s*$/.test(text) ? null : `${name} is not a built-in merge strategy`;
    case 'strategy_opts':
      return /^[-A-Za-z0-9= ]*\s*$/.test(text) ? null : `${name} holds more than merge options`;
    default:
      return null;
  }
}
