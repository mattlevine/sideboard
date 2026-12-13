#!/usr/bin/env node
/**
 * Add images to a pull request as a comment, or record a skip. This is the
 * only way an image leaves this Mac for a pull request (`SKILL.md`).
 *
 * Follows the project's image setting (Settings → Projects → Image uploads,
 * the autonomy dial): ask (default) uploads only a draft the person approved
 * with Upload on Needs you, allow uploads, never skips. The setting, the draft
 * file (`~/.sideboard/image-drafts.json`), and the gate are in
 * `scripts/outbound-gate.mjs`, mirrored from core
 * (`packages/core/src/store/outbound-drafts.ts`).
 *
 *   node .claude/skills/pr-images/upload.mjs policy
 *   node .claude/skills/pr-images/upload.mjs draft  --pr 12 --caption "..." --image .context/cli/a.png [--image b.png]
 *   node .claude/skills/pr-images/upload.mjs upload --pr 12 --caption "..." --image .context/cli/a.png [--dry-run]
 *   node .claude/skills/pr-images/upload.mjs check  --pr 12 --caption "..." --image .context/cli/a.png
 *   node .claude/skills/pr-images/upload.mjs skip   --pr 12 --reason "..."
 *   node .claude/skills/pr-images/upload.mjs evidence --pr 12 [--label review-tab] [--dir .context/evidence] [--dry-run]
 *
 * Evidence is only for a UI change: a pair whose after looks the same as its
 * before (no pixel change beyond a blinking caret) is skipped. It posts each
 * `computer_use capture` before/after pair from
 * `.context/evidence/` as one comment, side by side, through the same gate:
 * under ask it drafts each pair and prints its ask; run it again after the
 * answers to upload the approved pairs and skip the declined ones.
 *
 * Upload writes the images to the `sideboard-pr-images` branch of the repo
 * (one commit, `pr-<n>/<sha>.<ext>`) through the GitHub API, then comments on
 * the pull request with the caption and the images. The working tree and the
 * pull request's own branch are not touched.
 *
 * --repo owner/name overrides the origin remote. --project <checkout> names
 * the project when the cwd is not inside it. --dry-run applies the gate and
 * prints what would be uploaded. Nothing reaches GitHub.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import {
  arg,
  args,
  draftAskPayload,
  EXIT_WAITING,
  gitPaths,
  looksSecret,
  markDrafts,
  outboundGate,
  readDrafts,
  readPolicy,
  runCli,
  upsertPendingDraft,
} from '../../../scripts/outbound-gate.mjs';
import {
  displaySizes,
  EVIDENCE_DIR,
  EVIDENCE_ROOTS,
  evidenceCaption,
  evidenceCommentBody,
  evidenceMarker,
  evidenceSlug,
  latestPairs,
  matchesDisplay,
  pairShots,
  parseEvidenceName,
  pickEvidenceComment,
  pngSize,
  visibleChange,
} from './evidence.mjs';

export const IMAGES_BRANCH = 'sideboard-pr-images';
const MAX_BYTES = 10 * 1024 * 1024;
const CAPTION_LIMIT = 500;
const TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** The gate before an image reaches GitHub. allow uploads; never skips; ask uploads only an approved draft. */
export function imageGate(policy, draft) {
  return outboundGate('image', policy, draft);
}

/** Same id for the same repo, PR, caption, and image bytes (in order). Any change is a new draft. */
export function imageDraftId(repo, pr, caption, shas) {
  return createHash('sha256')
    .update(`${repo}\n${String(pr)}\n${String(caption).trim()}\n${shas.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}

/** The ask_user payload that shows the caption with Upload and Don't upload. The row shows the images. */
export function imageAskPayload(repo, pr, caption, count) {
  const what = count === 1 ? 'this image' : `these ${count} images`;
  return draftAskPayload(
    'image',
    caption,
    `Uploads ${what} to ${repo} and comments on PR #${pr} with this caption. Anyone who can see the repo can see ${count === 1 ? 'it' : 'them'}.`,
    `No image reaches PR #${pr}.`,
  );
}

/** `owner/name` from a GitHub remote URL (https or ssh), or null. */
export function repoFromRemote(url) {
  const match = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** Where each image lands on the images branch: `pr-<n>/<first 12 of sha256><ext>`. */
export function branchPath(pr, sha, file) {
  return `pr-${pr}/${sha.slice(0, 12)}${extname(file).toLowerCase()}`;
}

/** The comment: the caption, then each image from the commit that holds it. */
export function commentBody(repo, commit, caption, paths) {
  const images = paths.map((path) => `![${caption.replace(/[[\]\n]/g, ' ').trim()}](https://github.com/${repo}/blob/${commit}/${path}?raw=true)`);
  return `${caption}\n\n${images.join('\n\n')}\n`;
}

function originRepo() {
  try {
    return repoFromRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
}

/** Validate --pr / --caption / --image / --repo the same way for every command that names images. */
function imageArgs(command) {
  const pr = arg('--pr');
  const caption = arg('--caption')?.trim() ?? '';
  const files = args('--image');
  const repo = arg('--repo') || originRepo();
  if (!pr || !/^\d+$/.test(pr)) throw new Error(`${command} requires --pr <number>`);
  if (!caption) throw new Error(`${command} requires --caption (what the image shows)`);
  if (caption.length > CAPTION_LIMIT) throw new Error(`Caption is ${caption.length} characters. Keep it under ${CAPTION_LIMIT}.`);
  if (looksSecret(caption)) throw new Error('Refusing to upload. The caption looks like it contains a token.');
  if (!files.length) throw new Error(`${command} requires --image <file> (repeat for more)`);
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('No GitHub repo. Pass --repo owner/name.');
  // Needs you reads images from the checkout, so the person sees the exact file that would go out.
  const root = resolve(gitPaths().top || process.cwd());
  const images = files.map((file) => {
    const path = resolve(file);
    const rel = relative(root, path);
    if (!rel || rel.startsWith('..') || rel.split(sep).includes('..')) {
      throw new Error(`${file} is outside this checkout. Save it under .context/cli/ first.`);
    }
    if (!TYPES.has(extname(path).toLowerCase())) throw new Error(`${file} is not a png, jpg, gif, or webp.`);
    if (statSync(path).size > MAX_BYTES) throw new Error(`${file} is over 10MB.`);
    const bytes = readFileSync(path);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
  });
  const id = imageDraftId(repo, pr, caption, images.map((i) => i.sha256));
  return { pr: Number(pr), caption, images, repo, id, ...readPolicy('image') };
}

function print(value) {
  console.log(JSON.stringify({ ok: true, ...value }));
}

function draft() {
  const { pr, caption, images, repo, id, policy, project } = imageArgs('draft');
  if (policy !== 'ask') {
    const gate = imageGate(policy, null);
    if (gate.action === 'skip') return print({ pr, policy, project, action: 'skipped', reason: gate.reason });
    return print({ pr, policy, project, next: 'upload' });
  }
  const status = upsertPendingDraft('image', id, {
    pr,
    repo,
    caption,
    images: images.map(({ path, sha256 }) => ({ path, sha256 })),
    worktreePath: gitPaths().top || process.cwd(),
  });
  print({
    pr,
    policy,
    project,
    draft: id,
    status,
    next:
      status === 'pending'
        ? "Call ask_user with askUser exactly as printed. Then run upload with the same --pr, --caption, and --image if the answer is Upload, or skip if it is Don't upload."
        : `This draft is already ${status}. Run upload with the same arguments.`,
    askUser: imageAskPayload(repo, pr, caption, images.length),
  });
}

/** The gate for this exact set of images. Exits 5 while it waits. */
function gateFor(ctx) {
  const record = readDrafts('image').drafts[ctx.id] ?? null;
  const gate = imageGate(ctx.policy, record);
  if (gate.action === 'wait') {
    console.error(`${gate.reason} (PR #${ctx.pr}, draft ${ctx.id}, image uploads set to Ask for ${ctx.project}).`);
    process.exitCode = EXIT_WAITING;
  }
  return { gate, record };
}

/** Gate only, for an image about to be committed: action send or skip, or exit 5. */
function check() {
  const ctx = imageArgs('check');
  const { gate } = gateFor(ctx);
  if (gate.action !== 'wait') print({ pr: ctx.pr, policy: ctx.policy, draft: ctx.id, action: gate.action, reason: gate.reason });
}

function gh(argv, input) {
  return execFileSync('gh', argv, {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

const ghApi = (method, path, body) =>
  JSON.parse(gh(['api', '-X', method, path, ...(body ? ['--input', '-'] : [])], body ? JSON.stringify(body) : undefined) || 'null');

/** The images branch head, or null before the first upload. */
function branchHead(repo) {
  try {
    return ghApi('GET', `repos/${repo}/git/ref/heads/${IMAGES_BRANCH}`)?.object?.sha ?? null;
  } catch (error) {
    if (/HTTP 404|Not Found/.test(String(error?.stderr ?? error?.message))) return null;
    throw error;
  }
}

/** One commit on the images branch holding every image. Returns the commit sha and each path. */
function pushImages(repo, pr, images) {
  const entries = images.map((image) => {
    const blob = ghApi('POST', `repos/${repo}/git/blobs`, {
      content: image.bytes.toString('base64'),
      encoding: 'base64',
    });
    return { path: branchPath(pr, image.sha256, image.path), mode: '100644', type: 'blob', sha: blob.sha };
  });
  const parent = branchHead(repo);
  const baseTree = parent ? ghApi('GET', `repos/${repo}/git/commits/${parent}`).tree.sha : undefined;
  const tree = ghApi('POST', `repos/${repo}/git/trees`, { ...(baseTree ? { base_tree: baseTree } : {}), tree: entries });
  const commit = ghApi('POST', `repos/${repo}/git/commits`, {
    message: `Images for #${pr}`,
    tree: tree.sha,
    parents: parent ? [parent] : [],
  });
  if (parent) ghApi('PATCH', `repos/${repo}/git/refs/heads/${IMAGES_BRANCH}`, { sha: commit.sha, force: false });
  else ghApi('POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${IMAGES_BRANCH}`, sha: commit.sha });
  return { commit: commit.sha, paths: entries.map((e) => e.path) };
}

function upload() {
  const ctx = imageArgs('upload');
  const { pr, caption, images, repo, id, policy } = ctx;
  const dryRun = process.argv.includes('--dry-run');
  const { gate, record } = gateFor(ctx);
  if (gate.action === 'wait') return;
  if (gate.action === 'skip') {
    if (!dryRun && record?.status === 'declined') markDrafts('image', (_, key) => key === id, 'skipped', { answered: true });
    return print({ pr, policy, action: 'skipped', reason: gate.reason, ...(dryRun ? { dryRun: true } : {}) });
  }
  if (dryRun) {
    const paths = images.map((i) => branchPath(pr, i.sha256, i.path));
    return print({ dryRun: true, pr, repo, policy, draft: id, branch: IMAGES_BRANCH, wouldUpload: images.map((i) => i.path), paths, caption });
  }
  const pushed = pushImages(repo, pr, images);
  const body = commentBody(repo, pushed.commit, caption, pushed.paths);
  const url = gh(['pr', 'comment', String(pr), '-R', repo, '--body-file', '-'], body).trim();
  markDrafts('image', (_, key) => key === id, 'uploaded', { answered: true });
  print({ pr, repo, commit: pushed.commit, paths: pushed.paths, comment: url });
}

function skip() {
  const pr = arg('--pr');
  const reason = arg('--reason');
  const repo = arg('--repo') || originRepo();
  if (!pr || !/^\d+$/.test(pr)) throw new Error('skip requires --pr <number>');
  if (!reason?.trim()) throw new Error('skip requires --reason');
  if (!repo) throw new Error('No GitHub repo. Pass --repo owner/name.');
  // PR numbers repeat across repos: skip only this repo's drafts.
  const open = (d) => d.status === 'pending' || d.status === 'declined';
  markDrafts('image', (d) => d.repo === repo && String(d.pr) === pr && open(d), 'skipped');
  print({ pr: Number(pr), repo, action: 'skipped', reason: reason.trim() });
}

/** True when `path` is `dir` or inside it. */
const within = (dir, path) => {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith('..') && !rel.split(sep).includes('..'));
};

/** The evidence folder, refused unless it is under `.context/evidence/` or `.context/cli/` of this checkout. */
function evidenceDir(root) {
  const given = arg('--dir') || EVIDENCE_DIR;
  const want = resolve(given);
  const roots = EVIDENCE_ROOTS.map((r) => join(root, r));
  if (!roots.some((r) => within(r, want))) {
    throw new Error(`${given} is not under ${EVIDENCE_ROOTS.join('/ or ')}/ of this checkout. Evidence comes from computer_use capture.`);
  }
  let real;
  try {
    real = realpathSync(want);
  } catch {
    throw new Error(`No evidence in ${given}. Capture it with computer_use capture (evidence before, then after).`);
  }
  // A symlinked folder must still land in one of the roots.
  const realRoots = roots.map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return r;
    }
  });
  if (!realRoots.some((r) => within(r, real))) throw new Error(`${given} points outside ${EVIDENCE_ROOTS.join(' and ')}.`);
  return real;
}

/** One capture's bytes, refused when it is a link out of the folder, too big, not a PNG, or a whole display. */
function evidenceImage(dir, shot, displays) {
  const path = join(dir, shot.name);
  const real = realpathSync(path);
  if (!within(dir, real)) throw new Error(`${shot.name} points outside ${dir}.`);
  if (statSync(real).size > MAX_BYTES) throw new Error(`${shot.name} is over 10MB.`);
  const bytes = readFileSync(real);
  const size = pngSize(bytes);
  if (!size) throw new Error(`${shot.name} is not a PNG.`);
  if (matchesDisplay(size, displays())) {
    throw new Error(`${shot.name} is ${size.width}×${size.height}, the size of a whole display. Only window captures go on a pull request: retake it with computer_use capture.`);
  }
  return { path: real, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

/** One comment per label: edit this person's earlier evidence comment for it in place, or post the first. */
function postEvidenceComment(repo, pr, label, body) {
  const login = gh(['api', 'user', '--jq', '.login']).trim();
  const lines = gh(['api', '--paginate', `repos/${repo}/issues/${pr}/comments`, '--jq', '.[] | {id, user: .user.login, body}']);
  const comments = lines.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const existing = pickEvidenceComment(comments, evidenceMarker(label), login);
  if (existing) return ghApi('PATCH', `repos/${repo}/issues/comments/${existing.id}`, { body }).html_url;
  return gh(['pr', 'comment', String(pr), '-R', repo, '--body-file', '-'], body).trim();
}

/** Each label's newest before/after pair onto the PR, one comment per pair, through the image gate. */
function evidence() {
  const pr = arg('--pr');
  const repo = arg('--repo') || originRepo();
  const label = arg('--label') ? evidenceSlug(arg('--label')) : null;
  const dryRun = process.argv.includes('--dry-run');
  if (!pr || !/^\d+$/.test(pr)) throw new Error('evidence requires --pr <number>');
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('No GitHub repo. Pass --repo owner/name.');
  const worktreePath = gitPaths().top || process.cwd();
  const dir = evidenceDir(realpathSync(worktreePath));
  const { policy, project } = readPolicy('image');
  const base = { pr: Number(pr), repo, policy, project, ...(dryRun ? { dryRun: true } : {}) };
  if (policy === 'never') return print({ ...base, action: 'skipped', reason: imageGate(policy, null).reason });

  const shots = readdirSync(dir).flatMap((name) => {
    const parsed = parseEvidenceName(name);
    return parsed ? [{ ...parsed, name, path: name }] : [];
  });
  const pairs = latestPairs(pairShots(shots)).filter((p) => !label || p.label === label);
  if (!pairs.length) throw new Error(label ? `No evidence labeled ${label} in ${dir}.` : `No evidence in ${dir}.`);

  let screens = null;
  const displays = () => (screens ??= displaySizes());
  const asks = [];
  const sent = [];
  const skipped = [];
  for (const pair of pairs) {
    const missing = ['before', 'after'].find((side) => !pair[side]);
    if (missing) {
      skipped.push({ label: pair.label, reason: `No ${missing}. Capture evidence ${missing} with label ${pair.label}, then run evidence again.` });
      continue;
    }
    const images = [evidenceImage(dir, pair.before, displays), evidenceImage(dir, pair.after, displays)];
    // Before/after is proof of a UI change: an after that looks like its before is not one.
    const change = visibleChange(images[0].bytes, images[1].bytes);
    if (change ? !change.changed : images[0].sha256 === images[1].sha256) {
      skipped.push({
        label: pair.label,
        reason: `The after of ${pair.label} looks the same as its before${change?.pixels ? ' (only a caret-sized spot differs)' : ''}: no UI change, so no before/after. Capture after again once the change shows.`,
      });
      continue;
    }
    const caption = evidenceCaption(pair.label);
    const id = imageDraftId(repo, pr, caption, images.map((i) => i.sha256));
    const shown = images.map((i) => relative(worktreePath, i.path));
    const record = readDrafts('image').drafts[id] ?? null;
    if (policy === 'ask' && (!record || record.status === 'pending')) {
      const status = upsertPendingDraft('image', id, {
        pr: Number(pr),
        repo,
        caption,
        images: images.map(({ path, sha256 }) => ({ path, sha256 })),
        worktreePath,
      });
      asks.push({ label: pair.label, caption, draft: id, status, images: shown, askUser: imageAskPayload(repo, pr, caption, 2) });
      continue;
    }
    const gate = imageGate(policy, record);
    if (gate.action === 'skip') {
      if (!dryRun && record?.status === 'declined') markDrafts('image', (_, key) => key === id, 'skipped', { answered: true });
      skipped.push({ label: pair.label, draft: id, reason: gate.reason });
    } else if (dryRun) {
      sent.push({ label: pair.label, caption, draft: id, wouldUpload: shown, paths: images.map((i) => branchPath(pr, i.sha256, i.path)) });
    } else {
      const pushed = pushImages(repo, pr, images);
      const body = evidenceCommentBody(repo, pushed.commit, caption, pushed.paths, pair.label);
      const url = postEvidenceComment(repo, pr, pair.label, body);
      if (record) markDrafts('image', (_, key) => key === id, 'uploaded', { answered: true });
      sent.push({ label: pair.label, caption, draft: id, commit: pushed.commit, comment: url });
    }
  }
  const next = asks.length
    ? "Call ask_user once per entry in asks, with its askUser exactly as printed. After the answers, run evidence again with the same --pr: it uploads each pair the person approved and skips each one they declined."
    : undefined;
  print({ ...base, ...(asks.length ? { asks } : {}), [dryRun ? 'wouldUpload' : 'uploaded']: sent, skipped, ...(next ? { next } : {}) });
}

const COMMANDS = { policy: () => print(readPolicy('image')), draft, check, upload, skip, evidence };

runCli(import.meta.url, 'upload.mjs', COMMANDS);
