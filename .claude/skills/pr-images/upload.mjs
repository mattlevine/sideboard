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
import { readFileSync, statSync } from 'node:fs';
import { extname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  arg,
  args,
  draftAskPayload,
  EXIT_WAITING,
  gitPaths,
  markDrafts,
  outboundGate,
  readDrafts,
  readPolicy,
  writeDrafts,
} from '../../../scripts/outbound-gate.mjs';

export const IMAGES_BRANCH = 'sideboard-pr-images';
const MAX_BYTES = 10 * 1024 * 1024;
const CAPTION_LIMIT = 500;
const TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

const GATE_WORDS = {
  never: 'Image uploads are set to Never for this project',
  declined: "The person tapped Don't upload",
  doneStatus: 'uploaded',
  done: 'Already uploaded',
  waiting: 'Waiting for Upload on Needs you',
};

/** The gate before an image reaches GitHub. allow uploads; never skips; ask uploads only an approved draft. */
export function imageGate(policy, draft) {
  return outboundGate(policy, draft, GATE_WORDS);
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

function looksSecret(text) {
  return /gh[pousr]_|github_pat_|AKIA|xox[baprs]-|(?:^|[^A-Za-z0-9])sk-|BEGIN [A-Z ]*PRIVATE KEY/i.test(text);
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
    return { path, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  });
  const id = imageDraftId(repo, pr, caption, images.map((i) => i.sha256));
  return { pr: Number(pr), caption, images, repo, id, ...readPolicy('image') };
}

function print(value) {
  console.log(JSON.stringify({ ok: true, ...value }));
}

function draft() {
  const ctx = imageArgs('draft');
  const { pr, caption, images, repo, id, policy, project } = ctx;
  if (policy === 'never') return print({ pr, policy, project, action: 'skipped', reason: GATE_WORDS.never });
  if (policy === 'allow') return print({ pr, policy, project, next: 'upload' });
  const file = readDrafts('image');
  const existing = file.drafts[id];
  if (!existing || existing.status === 'pending') {
    file.drafts[id] = {
      id,
      pr,
      repo,
      caption,
      images,
      worktreePath: gitPaths().top || process.cwd(),
      status: 'pending',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    writeDrafts('image', file);
  }
  const status = file.drafts[id].status;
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
  if (gate.action !== 'wait') print({ pr: ctx.pr, policy: ctx.policy, draft: ctx.id, action: gate.action, ...(gate.reason ? { reason: gate.reason } : {}) });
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
      content: readFileSync(image.path).toString('base64'),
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
  if (!pr || !/^\d+$/.test(pr)) throw new Error('skip requires --pr <number>');
  if (!reason?.trim()) throw new Error('skip requires --reason');
  markDrafts('image', (d) => String(d.pr) === pr && (d.status === 'pending' || d.status === 'declined'), 'skipped');
  print({ pr: Number(pr), action: 'skipped', reason: reason.trim() });
}

const COMMANDS = { policy: () => print(readPolicy('image')), draft, check, upload, skip };

function isMain() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  const command = process.argv[2];
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!run) {
    console.error(`Usage: upload.mjs ${Object.keys(COMMANDS).join('|')}`);
    process.exitCode = 1;
  } else {
    try {
      run();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
