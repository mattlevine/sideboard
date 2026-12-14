/**
 * The autonomy dial for the skill scripts that send something off this Mac:
 * `.claude/skills/announce-on-x/post.mjs` (draft kind `post`, dial kind
 * `announce`) and `.claude/skills/pr-images/upload.mjs` (`image`).
 *
 * Mirrors core, which these scripts cannot import:
 * - the settings path and the dial's resolution: `resolveOutboundPolicy` in
 *   `packages/core/src/store/outbound-autonomy.ts`
 * - the ask wording: `OUTBOUND_DRAFT_ASKS` in `packages/core/src/store/outbound-autonomy.ts`
 * - the draft files: `packages/core/src/store/outbound-drafts.ts`
 * `outbound-autonomy.test.ts` runs both scripts against core's files, and
 * `outbound-dial.test.ts` checks `outboundPolicyFrom` against core's resolver.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const POLICIES = new Set(['ask', 'allow', 'never']);
/** Exit code while a draft waits on the person's answer. */
export const EXIT_WAITING = 5;

/**
 * Per kind: the ask wording (same strings as core `OUTBOUND_DRAFT_ASKS`), the
 * gate's reasons, and `doneStatus`, the status a sent draft has.
 */
const DRAFT_ASKS = {
  post: {
    header: 'Post to X',
    approve: 'Post',
    decline: "Don't post",
    never: 'Posting to X is set to Never for this project',
    declined: "The person tapped Don't post",
    doneStatus: 'posted',
    done: 'Already posted',
    waiting: 'Waiting for Post on Needs you',
  },
  image: {
    header: 'Upload image',
    approve: 'Upload',
    decline: "Don't upload",
    never: 'Image uploads are set to Never for this project',
    declined: "The person tapped Don't upload",
    doneStatus: 'uploaded',
    done: 'Already uploaded',
    waiting: 'Waiting for Upload on Needs you',
  },
};

const DRAFT_FILES = { post: 'x-post-drafts.json', image: 'image-drafts.json' };

/** Same path as core `outboundDraftsPath`. */
function draftsPath(kind, home = homedir()) {
  return join(home, '.sideboard', DRAFT_FILES[kind]);
}

/** Sideboard's app data directory (same rule as core `appDataDir`). */
function appDataDir() {
  const override = process.env.SIDEBOARD_APP_DATA?.trim();
  if (override) return override;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'sideboard');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'sideboard');
  return join(homedir(), '.local', 'share', 'sideboard');
}

const trimSlash = (path) => String(path ?? '').trim().replace(/\/+$/, '');

/** Kinds a legacy `post` setting still governs (core `LEGACY_POST_KINDS`). */
const LEGACY_POST_KINDS = new Set(['announce', 'comment']);

/**
 * One kind's stored policy, or null. A scope that stores neither `announce`
 * nor `comment` reads its legacy `post` as both; beside them, `post` is the
 * copy core writes back for older checkouts and is ignored.
 */
function storedPolicy(outbound, kind) {
  const own = outbound?.[kind];
  if (POLICIES.has(own)) return own;
  if (!LEGACY_POST_KINDS.has(kind) || [...LEGACY_POST_KINDS].some((k) => POLICIES.has(outbound?.[k]))) return null;
  return POLICIES.has(outbound?.post) ? outbound.post : null;
}

/**
 * The setting for one kind, as core `resolveOutboundPolicy` resolves it: the
 * governing profile (the project's own, else the nearest stored parent's),
 * else the all-projects default (`defaults.outbound`), else ask. A project
 * with a profile of its own does not take an unset kind from its parent. A
 * scope from before the split has only `post`, read for `announce` and
 * `comment`.
 */
export function outboundPolicyFrom(settings, projectPath, kind) {
  const projects = settings?.projects && typeof settings.projects === 'object' ? settings.projects : {};
  const want = trimSlash(projectPath);
  let best = null;
  let bestLen = 0;
  for (const key of want ? Object.keys(projects) : []) {
    const stored = trimSlash(key);
    if (stored && (stored === want || want.startsWith(`${stored}/`)) && stored.length > bestLen) {
      best = key;
      bestLen = stored.length;
    }
  }
  const own = best ? storedPolicy(projects[best]?.outbound, kind) : null;
  return own ?? storedPolicy(settings?.defaults?.outbound, kind) ?? 'ask';
}

let gitPathsCache = null;
/** This checkout's git common dir and top level, from one `git rev-parse` (empty outside git). */
export function gitPaths() {
  if (gitPathsCache) return gitPathsCache;
  let common = '';
  let top = '';
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    [common = '', top = ''] = out.trim().split('\n');
  } catch {
    // not a git checkout
  }
  gitPathsCache = { common, top };
  return gitPathsCache;
}

/** The value after `name` on the command line, or null. */
export function arg(name, argv = process.argv) {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

/** Every value given for a repeated flag (`--image a.png --image b.png`). */
export function args(name, argv = process.argv) {
  const out = [];
  argv.forEach((value, index) => {
    const next = argv[index + 1];
    if (value === name && next && !next.startsWith('--')) out.push(next);
  });
  return out;
}

/** The project checkout: --project, or the main checkout behind this worktree. */
function projectPath() {
  const given = arg('--project');
  if (given) return resolve(given);
  const { common, top } = gitPaths();
  if (common && basename(common) === '.git') return dirname(common);
  return top || process.cwd();
}

/** This project's setting for `kind`, read from Sideboard's settings file. */
export function readPolicy(kind) {
  const project = projectPath();
  const settings = readJson(join(appDataDir(), 'settings.json'), null);
  return { policy: outboundPolicyFrom(settings, project, kind), project };
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : undefined);
  renameSync(tmp, path);
}

export function readDrafts(kind) {
  const parsed = readJson(draftsPath(kind), null);
  return parsed && typeof parsed.drafts === 'object' && parsed.drafts ? { drafts: parsed.drafts } : { drafts: {} };
}

const writeDrafts = (kind, file) => writeJsonAtomic(draftsPath(kind), file, 0o600);

/**
 * Write a pending draft unless the person already answered it (an answered
 * draft keeps its answer). Keeps the first `createdAt`. Returns its status.
 */
export function upsertPendingDraft(kind, id, fields) {
  const file = readDrafts(kind);
  const existing = file.drafts[id];
  if (!existing || existing.status === 'pending') {
    file.drafts[id] = { id, ...fields, status: 'pending', createdAt: existing?.createdAt ?? new Date().toISOString() };
    writeDrafts(kind, file);
  }
  return file.drafts[id].status;
}

/** Set `status` on every draft `match(draft, id)` picks, in one write. `answered` stamps answeredAt. */
export function markDrafts(kind, match, status, { answered = false } = {}) {
  const file = readDrafts(kind);
  let changed = false;
  for (const [id, draft] of Object.entries(file.drafts)) {
    if (!match(draft, id)) continue;
    const stamp = answered ? { answeredAt: draft.answeredAt ?? new Date().toISOString() } : {};
    file.drafts[id] = { ...draft, status, ...stamp };
    changed = true;
  }
  if (changed) writeDrafts(kind, file);
}

/** The gate before anything of `kind` leaves this Mac. allow sends; never skips; ask sends only an approved draft. */
export function outboundGate(kind, policy, draft) {
  const words = DRAFT_ASKS[kind];
  if (policy === 'allow') return { action: 'send' };
  if (policy === 'never') return { action: 'skip', reason: words.never };
  if (!draft) return { action: 'wait', reason: 'No draft. Run draft first, then ask with the payload it prints.' };
  if (draft.status === 'approved') return { action: 'send' };
  if (draft.status === 'declined') return { action: 'skip', reason: words.declined };
  if (draft.status === words.doneStatus) return { action: 'skip', reason: words.done };
  if (draft.status === 'skipped') return { action: 'skip', reason: 'Already skipped' };
  return { action: 'wait', reason: words.waiting };
}

/** The ask_user payload: the exact text as the question, with the kind's two buttons. */
export function draftAskPayload(kind, question, approveDescription, declineDescription) {
  const ask = DRAFT_ASKS[kind];
  return {
    questions: [
      {
        header: ask.header,
        question,
        multiSelect: false,
        options: [
          { label: ask.approve, description: approveDescription },
          { label: ask.decline, description: declineDescription },
        ],
      },
    ],
  };
}

/** A token-shaped string in text that would leave this Mac. */
export function looksSecret(text) {
  return /gh[pousr]_|github_pat_|AKIA|xox[baprs]-|(?:^|[^A-Za-z0-9])sk-|BEGIN [A-Z ]*PRIVATE KEY/i.test(text);
}

/**
 * Run `commands[argv[2]]` when `moduleUrl` is the script node was started
 * with. An error prints its message and exits 1; an unknown command prints usage.
 */
export function runCli(moduleUrl, script, commands) {
  const entry = process.argv[1];
  if (!entry || moduleUrl !== pathToFileURL(entry).href) return;
  const command = process.argv[2];
  const run = Object.hasOwn(commands, command) ? commands[command] : null;
  if (!run) {
    console.error(`Usage: ${script} ${Object.keys(commands).join('|')}`);
    process.exitCode = 1;
    return;
  }
  Promise.resolve()
    .then(run)
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
