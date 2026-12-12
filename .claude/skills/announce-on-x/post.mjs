#!/usr/bin/env node
/**
 * Post one ship note to @sideboard_build, or record a skip.
 * Reads X_API_KEY, X_API_KEY_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET
 * from the environment. Never prints those values.
 *
 * Follows the project's post setting (Settings → Projects, the autonomy dial):
 * ask (default) posts only a draft the person approved with Post on Needs you,
 * allow posts, never records a skip. The draft file is shared with core
 * (`packages/core/src/store/post-drafts.ts`); keep the two in step.
 *
 *   node .claude/skills/announce-on-x/post.mjs status
 *   node .claude/skills/announce-on-x/post.mjs policy
 *   node .claude/skills/announce-on-x/post.mjs init
 *   node .claude/skills/announce-on-x/post.mjs draft --pr 123 --text "..." [--image file.png]
 *   node .claude/skills/announce-on-x/post.mjs skip --pr 123 --reason "ci only"
 *   node .claude/skills/announce-on-x/post.mjs post --pr 123 --text "..." [--image file.png] [--dry-run]
 *
 * --project <checkout> names the project when the cwd is not inside it.
 * --dry-run applies the gate and prints what would post. Nothing reaches X.
 */
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const LEDGER_PATH = join(homedir(), '.sideboard', 'x-announced.json');
const LOCK_PATH = join(homedir(), '.sideboard', 'x-announce.lock');
const DRAFTS_PATH = join(homedir(), '.sideboard', 'x-post-drafts.json');
/** Same strings as `packages/core/src/store/outbound-autonomy.ts`. */
export const POST_DRAFT_HEADER = 'Post to X';
export const POST_DRAFT_APPROVE = 'Post';
export const POST_DRAFT_DECLINE = "Don't post";
const POLICIES = new Set(['ask', 'allow', 'never']);
/** Exit code while a draft waits on Post. */
export const EXIT_WAITING = 5;
const DEFAULT_REPO = 'mattlevine/sideboard';
const EXPECTED_USERNAME = 'sideboard_build';
export const LOCK_MS = 2 * 60 * 1000;
const POST_LIMIT = 280;
const URL_WEIGHT = 23;

export function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** OAuth 1.0a signature base string. JSON bodies are not included. */
export function signatureBaseString(method, url, params) {
  const parsed = new URL(url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const all = { ...params };
  for (const [key, value] of parsed.searchParams) all[key] = value;
  const paramString = Object.keys(all)
    .sort()
    .map((key) => `${percentEncode(key)}=${percentEncode(all[key])}`)
    .join('&');
  return [method.toUpperCase(), percentEncode(baseUrl), percentEncode(paramString)].join('&');
}

export function signHmacSha1(baseString, consumerSecret, tokenSecret) {
  const key = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;
  return createHmac('sha1', key).update(baseString).digest('base64');
}

export function oauthHeader({
  method,
  url,
  consumerKey,
  consumerSecret,
  token,
  tokenSecret,
  nonce = randomBytes(16).toString('hex'),
  timestamp = Math.floor(Date.now() / 1000).toString(),
}) {
  const oauth = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp,
    oauth_token: token,
    oauth_version: '1.0',
  };
  const base = signatureBaseString(method, url, oauth);
  const signature = signHmacSha1(base, consumerSecret, tokenSecret);
  const signed = { ...oauth, oauth_signature: signature };
  const header = Object.keys(signed)
    .sort()
    .map((key) => `${percentEncode(key)}="${percentEncode(signed[key])}"`)
    .join(', ');
  return `OAuth ${header}`;
}

/** X counts each URL as 23 characters. */
export function weightedLength(text) {
  return text.replace(/https?:\/\/\S+/g, 'x'.repeat(URL_WEIGHT)).length;
}

/** Trim the note. A link in the text is left as written. */
export function shipNoteText(text) {
  const note = String(text ?? '').trim();
  if (!note) throw new Error('post requires --text');
  const length = weightedLength(note);
  if (length > POST_LIMIT) {
    throw new Error(`Post is ${length} characters. Keep it at or under ${POST_LIMIT}.`);
  }
  return note;
}


/** Sideboard's app data directory (same rule as core `appDataDir`). */
export function appDataDir(env = process.env, platform = process.platform) {
  const override = env.SIDEBOARD_APP_DATA?.trim();
  if (override) return override;
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'sideboard');
  if (platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'sideboard');
  return join(homedir(), '.local', 'share', 'sideboard');
}

function trimSlash(path) {
  return String(path ?? '').trim().replace(/\/+$/, '');
}

/** The project's post setting. Same match as core `findProjectProfileKey`; unset = ask. */
export function postPolicyFrom(settings, projectPath) {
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
  const policy = best ? projects[best]?.outbound?.post : null;
  return POLICIES.has(policy) ? policy : 'ask';
}

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

/** The project checkout: --project, or the main checkout behind this worktree. */
function projectPath() {
  const given = arg('--project');
  if (given) return resolve(given);
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common && basename(common) === '.git') return dirname(common);
  return git(['rev-parse', '--show-toplevel']) || process.cwd();
}

function readPolicy() {
  const project = projectPath();
  let settings = null;
  try {
    settings = JSON.parse(readFileSync(join(appDataDir(), 'settings.json'), 'utf8'));
  } catch {
    settings = null;
  }
  return { policy: postPolicyFrom(settings, project), project };
}

/** Same id as core `postDraftId`: PR, exact text, and image bytes. */
export function postDraftId(pr, text, imageSha256) {
  return createHash('sha256')
    .update(`${String(pr)}\n${String(text).trim()}\n${imageSha256 ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

function imageSha(image) {
  return image ? createHash('sha256').update(readFileSync(image)).digest('hex') : null;
}

export function readDrafts(path = DRAFTS_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed.drafts === 'object' && parsed.drafts) return { drafts: parsed.drafts };
  } catch {
    // missing or unreadable
  }
  return { drafts: {} };
}

function writeDrafts(file, path = DRAFTS_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function setDraftStatus(id, status) {
  const file = readDrafts();
  const draft = file.drafts[id];
  if (!draft) return;
  file.drafts[id] = { ...draft, status, answeredAt: draft.answeredAt ?? new Date().toISOString() };
  writeDrafts(file);
}

/**
 * The gate before anything reaches X. Mirrors core `postGate`.
 * allow posts; never skips; ask posts only an approved draft.
 */
export function postGate(policy, draft) {
  if (policy === 'allow') return { action: 'post' };
  if (policy === 'never') return { action: 'skip', reason: 'Posting is set to Never for this project' };
  if (!draft) return { action: 'wait', reason: 'No draft. Run draft first, then ask with the payload it prints.' };
  if (draft.status === 'approved') return { action: 'post' };
  if (draft.status === 'declined') return { action: 'skip', reason: "The person tapped Don't post" };
  if (draft.status === 'posted') return { action: 'skip', reason: 'Already posted' };
  if (draft.status === 'skipped') return { action: 'skip', reason: 'Already skipped' };
  return { action: 'wait', reason: 'Waiting for Post on Needs you' };
}

/** The ask_user payload that shows the exact post with Post and Don't post. */
export function postAskPayload(pr, text, hasImage) {
  return {
    questions: [
      {
        header: POST_DRAFT_HEADER,
        question: text,
        multiSelect: false,
        options: [
          {
            label: POST_DRAFT_APPROVE,
            description: hasImage
              ? `Posts this text and the image to @${EXPECTED_USERNAME} for PR #${pr}.`
              : `Posts this text to @${EXPECTED_USERNAME} for PR #${pr}.`,
          },
          { label: POST_DRAFT_DECLINE, description: `Records a skip for PR #${pr}.` },
        ],
      },
    ],
  };
}

function arg(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

function credentials() {
  const consumerKey = process.env.X_API_KEY ?? '';
  const consumerSecret = process.env.X_API_KEY_SECRET ?? '';
  const token = process.env.X_ACCESS_TOKEN ?? '';
  const tokenSecret = process.env.X_ACCESS_TOKEN_SECRET ?? '';
  const missing = [
    ['X_API_KEY', consumerKey],
    ['X_API_KEY_SECRET', consumerSecret],
    ['X_ACCESS_TOKEN', token],
    ['X_ACCESS_TOKEN_SECRET', tokenSecret],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(`Missing ${missing.join(', ')} in the environment. They are account Settings → Environment keys.`);
  }
  return { consumerKey, consumerSecret, token, tokenSecret };
}

function readLedger() {
  try {
    return JSON.parse(readFileSync(LEDGER_PATH, 'utf8'));
  } catch {
    return { repo: DEFAULT_REPO, account: EXPECTED_USERNAME, since: null, prs: {} };
  }
}

function writeLedger(ledger) {
  mkdirSync(join(homedir(), '.sideboard'), { recursive: true });
  const tmp = `${LEDGER_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`);
  renameSync(tmp, LEDGER_PATH);
}

function lockOwnerAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readFdText(fd) {
  const chunks = [];
  const buf = Buffer.alloc(256);
  let offset = 0;
  while (offset < 1024) {
    const n = readSync(fd, buf, 0, buf.length, offset);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    offset += n;
    if (n < buf.length) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeExclusive(lockPath, token) {
  const fd = openSync(lockPath, 'wx');
  try {
    writeFileSync(fd, token);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      // the exclusive file is already gone
    }
    throw error;
  }
  closeSync(fd);
}

/** A lock we do not own, or one older than LOCK_MS, can be removed. */
function isLockStale(raw, now, isAlive) {
  const owned = /^(\d+) (\d+)\s/.exec(raw);
  if (!owned) return true;
  const pid = Number(owned[1]);
  const ts = Number(owned[2]);
  if (!Number.isFinite(ts) || now - ts >= LOCK_MS) return true;
  return !isAlive(pid);
}

function takeStaleLock(lockPath, now, isAlive) {
  let fd;
  try {
    fd = openSync(lockPath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return 'retry';
    throw error;
  }
  try {
    if (!isLockStale(readFdText(fd), now, isAlive)) return 'busy';
    const owned = fstatSync(fd);
    let current;
    try {
      current = statSync(lockPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return 'retry';
      throw error;
    }
    if (current.ino !== owned.ino || current.dev !== owned.dev) return 'retry';
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return 'retry';
  } finally {
    closeSync(fd);
  }
}

/** Exclusive create. Returns the token to pass to releaseOwnedLock, or null if another live announce holds it. */
export function tryAcquireLock(lockPath, options = {}) {
  const now = options.now ?? Date.now();
  const isAlive = options.isAlive ?? lockOwnerAlive;
  const token = options.token ?? `${process.pid} ${now} ${randomBytes(8).toString('hex')}\n`;
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeExclusive(lockPath, token);
      return token;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    if (takeStaleLock(lockPath, now, isAlive) === 'busy') return null;
  }
  return null;
}

/** Unlink only when this token is still the file we created. */
export function releaseOwnedLock(lockPath, token) {
  let fd;
  try {
    fd = openSync(lockPath, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  try {
    if (readFdText(fd) !== token) return;
    const owned = fstatSync(fd);
    let current;
    try {
      current = statSync(lockPath);
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (current.ino !== owned.ino || current.dev !== owned.dev) return;
    try {
      unlinkSync(lockPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  } finally {
    closeSync(fd);
  }
}

function withLock(fn) {
  const token = tryAcquireLock(LOCK_PATH);
  if (!token) {
    console.error('Another announce is in progress.');
    process.exitCode = 3;
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => releaseOwnedLock(LOCK_PATH, token));
}

async function xFetch(url, { method = 'GET', body, headers } = {}) {
  const { consumerKey, consumerSecret, token, tokenSecret } = credentials();
  const authorization = oauthHeader({
    method,
    url,
    consumerKey,
    consumerSecret,
    token,
    tokenSecret,
  });
  const response = await fetch(url, {
    method,
    headers: { Authorization: authorization, ...headers },
    body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!response.ok) {
    const detail = (text || response.statusText).slice(0, 500);
    throw new Error(`X ${method} ${new URL(url).pathname} failed (${response.status}): ${detail}`);
  }
  return json;
}

async function whoami() {
  const me = await xFetch('https://api.x.com/2/users/me');
  const username = me?.data?.username ?? '';
  const id = me?.data?.id ?? '';
  if (username !== EXPECTED_USERNAME) {
    throw new Error(`Refusing to post. The token is @${username || 'unknown'}, not @${EXPECTED_USERNAME}.`);
  }
  return { id, username };
}

export function looksSecret(text) {
  return /gh[pousr]_|github_pat_|AKIA|xox[baprs]-|(?:^|[^A-Za-z0-9])sk-|BEGIN [A-Z ]*PRIVATE KEY/i.test(text);
}

async function alreadyOnTimeline(userId, note) {
  const timeline = await xFetch(
    `https://api.x.com/2/users/${userId}/tweets?max_results=100&tweet.fields=text`,
  );
  for (const tweet of timeline?.data ?? []) {
    if ((tweet.text ?? '').trim() === note) {
      return { tweetId: tweet.id, url: `https://x.com/${EXPECTED_USERNAME}/status/${tweet.id}` };
    }
  }
  return null;
}

function remember(pr, entry) {
  const ledger = readLedger();
  ledger.repo = DEFAULT_REPO;
  ledger.account = EXPECTED_USERNAME;
  ledger.prs ??= {};
  ledger.prs[String(pr)] = { ...entry, at: new Date().toISOString() };
  writeLedger(ledger);
  return ledger;
}

async function post() {
  return withLock(() => postWithinLock());
}

/** Validate --pr / --text / --image / --repo the same way for draft and post. */
function noteArgs(command) {
  const pr = arg('--pr');
  const text = arg('--text');
  const image = arg('--image');
  const repo = arg('--repo') || DEFAULT_REPO;
  if (!pr || !/^\d+$/.test(pr)) throw new Error(`${command} requires --pr <number>`);
  if (!text?.trim()) throw new Error(`${command} requires --text`);
  if (repo !== DEFAULT_REPO) throw new Error(`Refusing to announce ${repo}. This account is for ${DEFAULT_REPO}.`);
  if (looksSecret(text)) throw new Error('Refusing to post. The text looks like it contains a token.');
  const full = shipNoteText(text);
  const imagePath = image ? resolve(image) : null;
  const sha = imagePath ? imageSha(imagePath) : null;
  return { pr, full, imagePath, sha, id: postDraftId(pr, full, sha) };
}

function draft() {
  return withLock(() => draftWithinLock());
}

function draftWithinLock() {
  const { pr, full, imagePath, sha, id } = noteArgs('draft');
  const { policy, project } = readPolicy();
  const prior = readLedger().prs?.[pr];
  if (prior?.action === 'posted') {
    console.log(JSON.stringify({ ok: true, already: true, pr: Number(pr), ...prior }));
    return;
  }
  if (policy === 'never') {
    remember(pr, { action: 'skipped', reason: 'posting set to never' });
    console.log(JSON.stringify({ ok: true, pr: Number(pr), policy, project, action: 'skipped', reason: 'posting set to never' }));
    return;
  }
  if (policy === 'allow') {
    console.log(JSON.stringify({ ok: true, pr: Number(pr), policy, project, next: 'post' }));
    return;
  }
  const file = readDrafts();
  const existing = file.drafts[id];
  if (!existing || existing.status === 'pending') {
    file.drafts[id] = {
      id,
      pr: Number(pr),
      repo: DEFAULT_REPO,
      text: full,
      ...(imagePath ? { image: imagePath, imageSha256: sha } : {}),
      worktreePath: git(['rev-parse', '--show-toplevel']) || process.cwd(),
      status: 'pending',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    writeDrafts(file);
  }
  const status = file.drafts[id].status;
  console.log(
    JSON.stringify({
      ok: true,
      pr: Number(pr),
      policy,
      project,
      draft: id,
      status,
      next:
        status === 'pending'
          ? "Call ask_user with askUser exactly as printed. Then run post with the same --pr, --text, and --image if the answer is Post, or skip if it is Don't post."
          : `This draft is already ${status}. Run post with the same arguments.`,
      askUser: postAskPayload(pr, full, Boolean(imagePath)),
    }),
  );
}

async function postWithinLock() {
  const { pr, full, imagePath: image, id } = noteArgs('post');
  const dryRun = process.argv.includes('--dry-run');

  const ledger = readLedger();
  const prior = ledger.prs?.[pr];
  if (prior?.action === 'posted') {
    console.log(JSON.stringify({ ok: true, already: true, pr: Number(pr), ...prior }));
    return;
  }

  const { policy, project } = readPolicy();
  const gate = postGate(policy, readDrafts().drafts[id] ?? null);
  if (gate.action === 'wait') {
    console.error(`${gate.reason} (PR #${pr}, draft ${id}, posting set to Ask for ${project}).`);
    process.exitCode = EXIT_WAITING;
    return;
  }
  if (gate.action === 'skip') {
    if (!dryRun) {
      if (prior?.action !== 'skipped') remember(pr, { action: 'skipped', reason: gate.reason });
      if (readDrafts().drafts[id]?.status === 'declined') setDraftStatus(id, 'skipped');
    }
    console.log(JSON.stringify({ ok: true, pr: Number(pr), policy, action: 'skipped', reason: gate.reason, ...(dryRun ? { dryRun: true } : {}) }));
    return;
  }
  if (dryRun) {
    console.log(JSON.stringify({ ok: true, dryRun: true, pr: Number(pr), policy, draft: id, wouldPost: full, ...(image ? { image } : {}) }));
    return;
  }

  const me = await whoami();
  const existing = await alreadyOnTimeline(me.id, full);
  if (existing) {
    remember(pr, { action: 'posted', tweetId: existing.tweetId, url: existing.url });
    console.log(JSON.stringify({ ok: true, already: true, pr: Number(pr), ...existing }));
    return;
  }

  let mediaId = null;
  if (image) {
    const bytes = readFileSync(image);
    if (bytes.length > 5 * 1024 * 1024) throw new Error('Image is over 5MB.');
    const type = /\.jpe?g$/i.test(image) ? 'image/jpeg' : /\.webp$/i.test(image) ? 'image/webp' : 'image/png';
    const form = new FormData();
    form.append('media', new Blob([bytes], { type }), 'image');
    const uploadUrl = 'https://upload.twitter.com/1.1/media/upload.json';
    const uploaded = await xFetch(uploadUrl, { method: 'POST', body: form });
    mediaId = uploaded?.media_id_string ?? (uploaded?.media_id != null ? String(uploaded.media_id) : null);
    if (!mediaId) throw new Error('X accepted the image upload but returned no media id.');
  }

  const payload = mediaId ? { text: full, media: { media_ids: [mediaId] } } : { text: full };
  const created = await xFetch('https://api.x.com/2/tweets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const tweetId = created?.data?.id;
  if (!tweetId) throw new Error('X accepted the post but returned no tweet id.');
  const url = `https://x.com/${EXPECTED_USERNAME}/status/${tweetId}`;
  remember(pr, { action: 'posted', tweetId, url });
  if (readDrafts().drafts[id]) setDraftStatus(id, 'posted');
  console.log(JSON.stringify({ ok: true, pr: Number(pr), tweetId, url, text: full }));
}

function skip() {
  return withLock(() => skipWithinLock());
}

function skipWithinLock() {
  const pr = arg('--pr');
  const reason = arg('--reason');
  if (!pr || !/^\d+$/.test(pr)) throw new Error('skip requires --pr <number>');
  if (!reason?.trim()) throw new Error('skip requires --reason');
  const ledger = readLedger();
  if (ledger.prs?.[pr]?.action === 'posted') {
    console.log(JSON.stringify({ ok: true, pr: Number(pr), kept: 'posted' }));
    return;
  }
  remember(pr, { action: 'skipped', reason: reason.trim() });
  const file = readDrafts();
  let changed = false;
  for (const d of Object.values(file.drafts)) {
    if (String(d.pr) === pr && (d.status === 'pending' || d.status === 'declined')) {
      d.status = 'skipped';
      changed = true;
    }
  }
  if (changed) writeDrafts(file);
  console.log(JSON.stringify({ ok: true, pr: Number(pr), action: 'skipped', reason: reason.trim() }));
}

function init() {
  return withLock(() => initWithinLock());
}

function initWithinLock() {
  const ledger = readLedger();
  if (!ledger.since) ledger.since = new Date().toISOString();
  ledger.repo = DEFAULT_REPO;
  ledger.account = EXPECTED_USERNAME;
  ledger.prs ??= {};
  writeLedger(ledger);
  console.log(JSON.stringify({ ok: true, since: ledger.since, recorded: Object.keys(ledger.prs).length }));
}

function status() {
  const ledger = readLedger();
  console.log(JSON.stringify({ ok: true, path: LEDGER_PATH, ...ledger }));
}

function printPolicy() {
  console.log(JSON.stringify({ ok: true, ...readPolicy() }));
}

async function printWhoami() {
  const me = await whoami();
  console.log(JSON.stringify({ ok: true, ...me }));
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  const command = process.argv[2];
  const run =
    command === 'status'
      ? status
      : command === 'policy'
        ? printPolicy
        : command === 'draft'
          ? draft
      : command === 'whoami'
        ? printWhoami
        : command === 'init'
        ? init
        : command === 'skip'
          ? skip
          : command === 'post'
            ? post
            : null;
  if (!run) {
    console.error('Usage: post.mjs status|policy|whoami|init|draft|skip|post');
    process.exitCode = 1;
  } else {
    Promise.resolve(run()).catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
  }
}
