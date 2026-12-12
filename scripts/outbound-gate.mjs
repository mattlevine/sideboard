/**
 * The autonomy dial for the skill scripts that send something off this Mac:
 * `.claude/skills/announce-on-x/post.mjs` (post) and
 * `.claude/skills/pr-images/upload.mjs` (image).
 *
 * Mirrors core, which these scripts cannot import:
 * - the settings path and project match: `packages/core/src/store/project-profile.ts`
 * - the ask wording: `OUTBOUND_DRAFT_ASKS` in `packages/core/src/store/outbound-autonomy.ts`
 * - the draft files: `packages/core/src/store/outbound-drafts.ts`
 * `outbound-autonomy.test.ts` runs both scripts against core's files to keep them in step.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const POLICIES = new Set(['ask', 'allow', 'never']);
/** Exit code while a draft waits on the person's answer. */
export const EXIT_WAITING = 5;

/** Same strings as core `OUTBOUND_DRAFT_ASKS`. */
export const DRAFT_ASKS = {
  post: { header: 'Post to X', approve: 'Post', decline: "Don't post" },
  image: { header: 'Upload image', approve: 'Upload', decline: "Don't upload" },
};

const DRAFT_FILES = { post: 'x-post-drafts.json', image: 'image-drafts.json' };

/** Same path as core `outboundDraftsPath`. */
export function draftsPath(kind, home = homedir()) {
  return join(home, '.sideboard', DRAFT_FILES[kind]);
}

/** Sideboard's app data directory (same rule as core `appDataDir`). */
export function appDataDir() {
  const override = process.env.SIDEBOARD_APP_DATA?.trim();
  if (override) return override;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'sideboard');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'sideboard');
  return join(homedir(), '.local', 'share', 'sideboard');
}

const trimSlash = (path) => String(path ?? '').trim().replace(/\/+$/, '');

/** The project's setting for one kind. Same match as core `findProjectProfileKey`; unset = ask. */
export function outboundPolicyFrom(settings, projectPath, kind) {
  const projects = settings?.projects;
  const want = trimSlash(projectPath);
  if (!want || !projects || typeof projects !== 'object') return 'ask';
  let best = null;
  let bestLen = 0;
  for (const key of Object.keys(projects)) {
    const stored = trimSlash(key);
    if (!stored) continue;
    if ((stored === want || want.startsWith(`${stored}/`)) && stored.length > bestLen) {
      best = key;
      bestLen = stored.length;
    }
  }
  const policy = best ? projects[best]?.outbound?.[kind] : null;
  return POLICIES.has(policy) ? policy : 'ask';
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
export function projectPath() {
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

export const writeDrafts = (kind, file) => writeJsonAtomic(draftsPath(kind), file, 0o600);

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

/**
 * The gate before anything leaves this Mac. allow sends; never skips; ask
 * sends only an approved draft. `words` names the kind's reasons
 * (`never`, `declined`, `done`, `waiting`) and `doneStatus`, the status a sent
 * draft has (`posted`, `uploaded`).
 */
export function outboundGate(policy, draft, words) {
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
