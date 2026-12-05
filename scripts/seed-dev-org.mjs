#!/usr/bin/env node
/**
 * Seed a DEV Sideboard data dir with an example org chart:
 * Chief of Staff → Orchestrators → workspaces → agents, covering every UI state
 * (running, blocked, idle, error, archived, quota chain, legacy parentless,
 * fork grandchild, 2-layer PR stack, depth 3).
 *
 *   pnpm --filter @sideboard-ai/core build      # the script imports core dist
 *   node scripts/seed-dev-org.mjs               # seeds <worktree>/.sideboard/dev-app-data
 *   node scripts/seed-dev-org.mjs --reset       # removes only what it seeded
 *   node scripts/seed-dev-org.mjs --data <dir>  # another dev dir (or SIDEBOARD_APP_DATA)
 *
 * Refuses the production data dir (~/Library/Application Support/sideboard
 * and the other platform defaults) and any dir not named like a dev dir.
 *
 * Seeded "running" chats get a detached `sleep` keeper as agentPid so
 * reconcile does not reclaim them as dead (that wakes the parent orchestrator
 * and runs a real agent turn). Stopping or messaging a seeded chat in the
 * app DOES run real agent turns. --reset deletes records before it kills
 * keepers for the same reason. Quit the dev app before seeding or resetting.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function productionDirs() {
  const home = homedir();
  return [
    join(home, 'Library', 'Application Support', 'sideboard'),
    join(home, 'Library', 'Application Support', '@sideboard-ai', 'desktop'),
    join(home, '.local', 'share', 'sideboard'),
    join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'sideboard'),
  ];
}

function resolveDataDir() {
  const raw = opt('--data') || process.env.SIDEBOARD_APP_DATA?.trim() || join(repoRoot, '.sideboard', 'dev-app-data');
  const dir = resolve(raw);
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  for (const prod of productionDirs()) {
    const p = existsSync(prod) ? realpathSync(prod) : prod;
    if (real === p || real.startsWith(p + sep)) {
      throw new Error(`Refusing to seed the production data dir: ${real}`);
    }
  }
  const name = basename(real);
  if (!/dev|demo|seed|test|tmp/i.test(name) && !real.includes(`${sep}.sideboard${sep}`)) {
    throw new Error(`Refusing ${real}: not a dev data dir (name it *dev*/*demo*/*test*, or use <worktree>/.sideboard/dev-app-data).`);
  }
  return real;
}

const dataDir = resolveDataDir();
process.env.SIDEBOARD_APP_DATA = dataDir;
const manifestPath = join(dataDir, 'seed-dev-org.json');
console.log(`Data dir: ${dataDir}`);

const distEntry = join(repoRoot, 'packages', 'core', 'dist', 'index.js');
if (!existsSync(distEntry)) throw new Error('Build core first: pnpm --filter @sideboard-ai/core build');
const core = await import(pathToFileURL(distEntry).href);
const { createEmptyThread, writeThread, readThread, updateThread, deleteThreadRecord, ensureRootOrchestrator, createGlobalChat } = core;

function readManifest() {
  return existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
}

function killPid(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

function reset() {
  const m = readManifest();
  if (!m) {
    console.log('Nothing seeded here.');
    return;
  }
  // Records first: a keeper that dies while its chat still says running is
  // reclaimed as a dead turn and wakes the parent orchestrator.
  for (const id of m.threadIds) {
    try {
      deleteThreadRecord(id);
    } catch {
      rmSync(join(dataDir, 'threads', `${id}.json`), { force: true });
    }
    rmSync(join(dataDir, 'threads', `${id}.live.json`), { force: true });
  }
  if (m.rootSeeded && readThread(m.rootSeeded)) updateThread(m.rootSeeded, { messages: [] });
  for (const pid of m.keeperPids) killPid(pid);
  rmSync(join(dataDir, 'demo-repos'), { recursive: true, force: true });
  rmSync(join(dataDir, 'demo-worktrees'), { recursive: true, force: true });
  rmSync(manifestPath, { force: true });
  console.log(`Removed ${m.threadIds.length} seeded chats, ${m.keeperPids.length} keepers, demo repos.`);
}

if (flag('--reset')) {
  reset();
  process.exit(0);
}
if (readManifest()) reset();

// ---------------------------------------------------------------- helpers
const manifest = { threadIds: [], keeperPids: [], rootSeeded: null };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const msg = (role, text, minAgo, extra = {}) => ({ role, text, ts: ago(minAgo), ...extra });
/** Agent turn with tool parts: the transcript renders parts, so the reply text is a text part too. */
const agentReply = (text, minAgo, tools) => msg('agent', text, minAgo, { parts: [...tools, { type: 'text', text }] });
const tool = (name, input, result) => ({ type: 'tool', id: `seed-${Math.random().toString(36).slice(2)}`, name, input, result, status: 'done' });

function makeRepo(name, files) {
  const dir = join(dataDir, 'demo-repos', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=Sideboard Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-q', '-m', 'Initial commit');
  return dir;
}

function commitFile(cwd, file, body, message) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), body);
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Sideboard Demo', '-c', 'user.email=demo@example.invalid', 'commit', '-q', '-m', message);
}

function makeWorktree(repo, slug, base = 'main', commit) {
  const path = join(dataDir, 'demo-worktrees', slug);
  mkdirSync(dirname(path), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', `thread/${slug}`, path, base);
  if (commit) commitFile(path, commit.file, commit.body, commit.message);
  return { path, branch: `thread/${slug}` };
}

/** Detached long-lived process so a seeded `running` chat has a live agentPid. */
function keeper() {
  const child = spawn('/bin/sleep', ['2592000'], { detached: true, stdio: 'ignore' });
  child.unref();
  manifest.keeperPids.push(child.pid);
  let startedAt = null;
  try {
    startedAt = execFileSync('ps', ['-o', 'lstart=', '-p', String(child.pid)]).toString().trim() || null;
  } catch {
    /* best effort */
  }
  return { agentPid: child.pid, agentPidStartedAt: startedAt };
}

function save(thread, patch = {}) {
  const next = { ...thread, ...patch };
  writeThread(next);
  if (!manifest.threadIds.includes(next.id)) manifest.threadIds.push(next.id);
  return next;
}

function orchestrator(title, goal, parentThreadId, patch = {}) {
  const t = createGlobalChat({ title, sourceRef: goal, agent: patch.agent ?? 'claude', parentThreadId });
  return save(t, patch);
}

function workspace({ repo, slug, title, parent, base, commit, agent = 'claude', ...patch }) {
  const archived = patch.status === 'archived';
  const wt = archived ? { path: join(dataDir, 'demo-worktrees', slug), branch: `thread/${slug}` } : makeWorktree(repo, slug, base, commit);
  const t = createEmptyThread({
    title,
    userSetTitle: true,
    sourceType: 'branch',
    sourceRef: base ?? 'main',
    branchName: wt.branch,
    worktreePath: wt.path,
    repoPath: repo,
    agent,
    autonomy: 'full',
    parentThreadId: parent,
    status: 'idle',
  });
  return save(t, patch);
}

// ------------------------------------------------------------------ repos
const phoneRepo = makeRepo('phone-app', {
  'README.md': '# phone-app (demo)\n\nThrowaway repo seeded by scripts/seed-dev-org.mjs.\n',
  'src/sync.ts': 'export function sync() {\n  return true;\n}\n',
});
const billingRepo = makeRepo('billing-service', {
  'README.md': '# billing-service (demo)\n\nThrowaway repo seeded by scripts/seed-dev-org.mjs.\n',
  'db/schema.sql': 'create table invoices (id serial primary key);\n',
});

// ------------------------------------------------------- Chief of Staff
const top = ensureRootOrchestrator();
if (!top.messages.length && !top.sessionId) {
  manifest.rootSeeded = top.id;
} else {
  console.log(`Chief of Staff ${top.id} already has history; leaving its messages alone.`);
}

// --------------------------------------------------------------- orchestrators
const phone = orchestrator('Phone sync', 'Make phone ↔ Mac sync survive flaky networks: retry queue, conflict banner, no lost edits.', top.id, {
  status: 'running',
  ...keeper(),
  messages: [
    msg('user', 'Own phone sync reliability. Start with the retry queue on reconnect.', 52),
    msg('agent', 'Opened two workspaces: the retry queue (running now) and the conflict banner. I will report back when the retry queue has a draft PR.', 50),
    msg('user', 'Conflict banner looks stuck, can you try the other approach in a fork?', 8),
  ],
});
const review = orchestrator('Review queue', 'Pick up eng-review PRs in order and leave reviews in chat for the user to approve.', top.id, {
  agentBlock: {
    reason: 'Two PRs touch billing — review #212 or #215 first?',
    source: 'ask_user',
    at: ago(4),
    questions: [{ question: 'Two PRs touch billing — review #212 or #215 first?', header: 'Order', options: [{ label: '#212 first', description: 'Schema change; #215 builds on it' }, { label: '#215 first', description: 'Smaller, unblocks the phone team' }] }],
  },
  messages: [
    msg('user', 'Work through the review queue today.', 40),
    msg('agent', 'Two PRs touch billing — review #212 or #215 first?', 4),
  ],
});
const billing = orchestrator('Billing v2', 'Ship usage-based billing: schema, API, and a safe backfill of old invoices.', top.id, {
  messages: [
    msg('user', 'Plan and run Billing v2.', 180),
    msg('agent', 'Schema and API are a 2-layer PR stack. Migrations are big enough for their own orchestrator, which opened a Backfill orchestrator for the invoice backfill.', 170),
  ],
});
const migrations = orchestrator('Billing migrations', 'Own every billing data migration; nothing runs in prod without a dry run.', billing.id, {
  messages: [msg('user', 'Own the billing migrations.', 160), msg('agent', 'Created a Backfill orchestrator for the invoice backfill and kept the schema migration here.', 158)],
});
const backfill = orchestrator('Backfill', 'Backfill historical invoices into the v2 tables, in batches, with a dry run first.', migrations.id, {
  messages: [msg('user', 'Run the invoice backfill dry run.', 30), msg('agent', 'Dry run is running in the backfill workspace.', 29)],
});
const release = orchestrator('Release', 'Cut v0.2: changelog, notarized Mac build, npm publish.', top.id, {
  messages: [msg('user', 'Cut v0.2.', 300), msg('agent', 'Started notarization. Claude hit its session limit; continuing on Codex.', 240)],
});
const releaseTip = orchestrator('Release', release.sourceRef, release.id, {
  agent: 'codex',
  quotaContinuedFromId: release.id,
  messages: [msg('user', 'claude hit a session/usage limit. Continue this chat on codex using the attached handoff.', 239), msg('agent', 'Picked up from the handoff. Notarization passed; changelog workspace is open.', 200)],
});
// Forward link, as quota failover writes it (wakes and the org chart follow these).
save(readThread(release.id), { quotaContinuationIds: [releaseTip.id] });
// Errored orchestrator: shows in Needs you (labelled Orchestrator) and as a red dot on the org chart.
const legacy = orchestrator('Docs cleanup', 'Tidy the docs folder (an older orchestration chat with no parent).', null, {
  status: 'error',
  lastError: 'claude exited with code 1: the docs workspace was removed while a turn was running',
  messages: [msg('user', 'Clean up the docs folder.', 2000), msg('agent', 'Done for now; one workspace left open.', 1990), msg('user', 'Finish the last pass on the docs index.', 12)],
});

// ------------------------------------------------------------- workspaces
const ws = (o) => workspace(o);
ws({ repo: phoneRepo, slug: 'phone-retry-queue', title: 'sync: retry queue on reconnect', parent: phone.id, status: 'running', ...keeper(),
  messages: [msg('user', 'Add a retry queue that replays edits after reconnect.', 49)] });
const banner = ws({ repo: phoneRepo, slug: 'phone-conflict-banner', title: 'sync: conflict banner', parent: phone.id,
  messages: [msg('user', 'Show a banner when the Mac and phone edited the same chat.', 48), msg('agent', 'Banner renders, but the diff merge is wrong. Needs another approach.', 20)] });
ws({ repo: phoneRepo, slug: 'phone-conflict-banner-alt', title: 'sync: conflict banner (fork, CRDT merge)', parent: banner.id, agent: 'cursor',
  messages: [msg('user', 'Forked from "sync: conflict banner": try a CRDT merge instead.', 7)] });
const pr212 = ws({ repo: billingRepo, slug: 'review-212', title: 'Review #212 billing schema', parent: review.id,
  messages: [msg('user', 'Review PR #212.', 38), msg('agent', 'Review written in chat: 2 blocking, 3 nits.', 30)] });
save(createEmptyThread({ ...pr212, title: 'Codex second opinion', agent: 'codex', messages: [msg('user', 'Second opinion on #212.', 25)] }));
ws({ repo: billingRepo, slug: 'review-215', title: 'Review #215 phone webhooks', parent: review.id, status: 'error',
  lastError: 'gh: authentication required (run gh auth login)', messages: [msg('user', 'Review PR #215.', 35)] });
// 2-layer stack: API branches from the schema branch.
ws({ repo: billingRepo, slug: 'billing-schema', title: 'billing: schema', parent: billing.id,
  commit: { file: 'db/v2.sql', body: 'create table usage_events (id serial primary key);\n', message: 'billing: v2 tables' },
  stackId: 'demo-billing-v2', stackLayer: 1, messages: [msg('user', 'Layer 1: v2 tables.', 165)] });
ws({ repo: billingRepo, slug: 'billing-api', title: 'billing: API', parent: billing.id, base: 'thread/billing-schema',
  commit: { file: 'src/usage-api.ts', body: 'export const usage = () => [];\n', message: 'billing: usage API' },
  stackId: 'demo-billing-v2', stackLayer: 2, messages: [msg('user', 'Layer 2: usage API on the v2 tables.', 150)] });
ws({ repo: billingRepo, slug: 'billing-spike', title: 'billing: pricing spike', parent: billing.id, status: 'archived', archivedAt: ago(600),
  messages: [msg('user', 'Spike on pricing tiers.', 900)] });
ws({ repo: billingRepo, slug: 'backfill-invoices', title: 'backfill: invoices dry run', parent: backfill.id, status: 'running', ...keeper(),
  messages: [msg('user', 'Dry-run the invoice backfill in batches of 500.', 29)] });
ws({ repo: phoneRepo, slug: 'release-notarize', title: 'release: notarize', parent: release.id,
  messages: [msg('user', 'Notarize the Mac build.', 250), msg('agent', 'Notarized.', 205)] });
ws({ repo: phoneRepo, slug: 'release-changelog', title: 'release: changelog', parent: releaseTip.id, agent: 'codex',
  messages: [msg('user', 'Write the v0.2 changelog.', 199)] });
ws({ repo: phoneRepo, slug: 'docs-cleanup', title: 'docs: remove stale guides', parent: legacy.id,
  messages: [msg('user', 'Delete guides that point at removed commands.', 1985)] });

// ------------------------------------------------ Chief of Staff transcript
if (manifest.rootSeeded) {
  const link = (t) => `[${t.title}](sideboard://chat/${t.id})`;
  updateThread(top.id, {
    messages: [
      msg('user', "What's going on?", 6),
      agentReply([
        'Here is the org right now:',
        `- ${link(phone)} orchestrator is **running**: retry queue in progress; conflict banner is being retried in a fork.`,
        `- ${link(review)} orchestrator is **blocked** on you: review #212 or #215 first? (#215 also failed: gh needs auth.)`,
        `- ${link(billing)} orchestrator is idle: schema → API stack is open; ${link(backfill)} orchestrator is running the invoice dry run.`,
        `- ${link(releaseTip)} orchestrator continued on Codex after a session limit; changelog is open.`,
        `- ${link(legacy)} is an older chat with no parent; it reports to me in the org chart.`,
      ].join('\n'), 5, [tool('mcp__sideboard__list_org', {}, '{"rootOrchestratorId":"…","org":[…]}')]),
      msg('user', 'Answer the review question: #212 first.', 2),
      msg('agent', `That question is for you in ${link(review)} — open it and pick #212 there so it carries on.`, 1),
    ],
  });
}

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Seeded ${manifest.threadIds.length} chats (${manifest.keeperPids.length} running keepers). Reset: node scripts/seed-dev-org.mjs --reset`);
