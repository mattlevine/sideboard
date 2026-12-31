/**
 * The Mac's inventory of a prompt automation
 * (docs/system/cloud-automations-inventory.md): what its job uses, worked out
 * so the person does not have to describe it. It reads past runs and follows
 * the files they name, has a model propose with a reason for each, and holds
 * that to the code gate. It sends nothing and runs none of the job's code.
 */
import { posix } from 'node:path';
import { canonicalJson, sha256B64url, utf8 } from '../../encoding.js';
import { claudeProjectDirName } from '../../../mirror/session-files.js';
import { scheduleProjectPath } from '../../../store/schedule-project.js';
import type { ScheduledTask } from '../../../store/schedule-types.js';
import { listProjectId } from '../../list-ids.js';
import { namedFileStamp } from '../named-files.js';
import { parseRunUses } from '../run-uses-spec.js';
import type { RunInventory, RunUses, TakeInventory } from '../run-uses.js';
import type { PromptProject } from '../prompt-types.js';
import { gateFiles, isFileThere, type Candidate, type Gated, type GateRules, type ListedFile } from './file-gate.js';
import { followFiles, under, type Followed, type Found } from './follow-files.js';
import { agentHome, macInventoryDeps, type InventoryDeps } from './inventory-deps.js';
import { readPastRuns, type PastRuns } from './past-runs.js';
import { runParts, VERCEL_IDS, type Parts } from './run-parts.js';
import { withoutKeys } from './secret-content.js';
import { readQueries, type QueryRead } from './source-queries.js';

export interface InventorySeen {
  /** Path → what was there, for every file looked at. */
  stamps: Record<string, string | null>;
  /** What the job's words and code reach, whether or not it was listed. */
  reach: string[];
  /** The prompt, schedule and project it was taken for. */
  basis: string;
}

/** A `RunInventory`, with what is needed to tell later whether it still holds. */
export interface TakenInventory extends RunInventory {
  seen: InventorySeen;
}

interface Collected {
  task: ScheduledTask;
  past: PastRuns;
  followed: Followed;
  project: PromptProject | null;
  repoPath: string | null;
  candidates: Map<string, Found>;
  rules: GateRules;
  blockers: string[];
  seen: InventorySeen;
}

const basisOf = (task: ScheduledTask, repoPath: string | null): string =>
  sha256B64url(utf8(canonicalJson({ name: task.name, prompt: task.prompt, when: task.when, chat: task.threadId, project: repoPath })));

const agentOf = (task: ScheduledTask, deps: InventoryDeps): string => task.agent ?? (task.threadId ? deps.chat(task.threadId)?.agent : null) ?? 'claude';

/** The instruction and memory files the Mac's agent loads for this job, with what they import. */
function instructionFiles(task: ScheduledTask, past: PastRuns, followed: Followed, deps: InventoryDeps): Array<{ path: string; why: string }> {
  const { home } = deps;
  const agent = agentOf(task, deps);
  const { file, names } = agentHome(home, agent);
  const out = new Map<string, string>();
  const add = (path: string, why: string) => {
    if (under(home, path) && !deps.privateDirs.some((d) => under(d, path)) && isFileThere(path) && !out.has(path)) out.set(path, why);
  };
  add(file, 'Your instructions for every run');
  const dirs = [...new Set([followed.cwd, ...past.cwds.slice(0, 1)])].filter((d) => d === home || under(home, d));
  for (const cwd of dirs) {
    for (let dir = cwd; under(home, dir); dir = posix.dirname(dir)) {
      for (const name of names) add(posix.join(dir, name), 'Instructions the agent loads where it runs');
    }
    if (agent !== 'codex') {
      add(posix.join(home, '.claude', 'projects', claudeProjectDirName(cwd), 'memory', 'MEMORY.md'), 'The agent’s memory where it runs');
    }
  }
  for (const skill of past.skills) {
    if (/^[\w-]+$/.test(skill)) add(posix.join(home, agent === 'codex' ? '.codex' : '.claude', 'skills', skill, 'SKILL.md'), 'A skill used in a past run');
  }
  return [...out].map(([path, why]) => ({ path, why }));
}

async function collect(scheduleId: string, deps: InventoryDeps): Promise<Collected> {
  const task = deps.task(scheduleId);
  if (!task) throw new Error(`Automation not found: ${scheduleId}`);
  const { home } = deps;
  const blockers: string[] = [];

  const repoPath = scheduleProjectPath(task, deps.chat);
  let project: PromptProject | null = null;
  if (repoPath) {
    const repo = await deps.repoOf(repoPath);
    if (repo) project = { projectId: listProjectId(repoPath), repo, path: under(home, repoPath) ? repoPath : null };
    else blockers.push('Its project has no GitHub repository your cloud can check out');
  }

  const past = readPastRuns({ task, chat: deps.chat }, { home, cwd: home });
  const followed = followFiles({ prompt: task.prompt, past, projectPath: repoPath, home, privateDirs: deps.privateDirs });
  if (!past.runs) blockers.push('Run it on this Mac first: what it uses is read from its runs');

  const candidates = new Map(followed.candidates);
  for (const { path, why } of instructionFiles(task, past, followed, deps)) {
    const had = candidates.get(path);
    candidates.set(path, { read: true, write: false, needed: false, ...had, path, instructions: true, coded: true, why: [why] });
  }
  // `@path` in an instruction file loads another with it.
  for (const c of [...candidates.values()].filter((x) => x.instructions)) {
    for (const path of importsOf(c.path, deps)) {
      if (!candidates.has(path)) candidates.set(path, { path, read: true, write: false, needed: false, instructions: true, coded: true, why: [`Loaded by ${posix.basename(c.path)}`] });
    }
  }

  const unchanged = new Set<string>();
  if (project?.path) {
    // The project's checkout, and the worktrees of it the runs were in: no other repository's files come with it.
    const worktrees = [task.threadId, task.lastThreadId, ...task.runs.map((r) => r.threadId)].flatMap((id) => {
      const chat = id ? deps.chat(id) : null;
      return chat && chat.repoPath === repoPath ? [chat.worktreePath] : [];
    });
    for (const checkout of new Set([project.path, ...worktrees])) {
      const inside = [...candidates.keys()].filter((p) => under(checkout, p));
      if (inside.length) for (const path of await deps.unchangedInGit(checkout, inside)) unchanged.add(path);
    }
  }
  const rules: GateRules = { home, privateDirs: deps.privateDirs, known: deps.knownKeys(), checkedOut: (path) => unchanged.has(path) };

  const coded = followed.facts.paths.flatMap((r) => r.candidates.filter(isFileThere).map((p) => `${r.write ? 'write' : 'file'}:${p}`));
  const queries = readQueries(followed.sources, followed.runs);
  const reach = [
    ...coded,
    ...[...candidates.values()].filter((c) => c.instructions).map((c) => `file:${c.path}`),
    ...followed.sources.flatMap((f) => f.tokens.flatMap((t) => (t.kind === 'str' ? [...t.text.matchAll(VERCEL_IDS)].map((m) => `vercel:${m[1]}`) : []))),
    ...[...followed.runs].map((p) => `file:${p}`),
    ...followed.facts.hosts.map((h) => `site:${h}`),
    ...followed.facts.env.map((e) => `key:${e}`),
    ...followed.facts.programs.map((p) => `program:${p}`),
    ...queries.queries.map((q) => `query:${q.project}:${q.text}`),
    ...queries.projects.map((p) => `supabase:${p}`),
  ];
  const stamps = { ...followed.stamps };
  return { task, past, followed, project, repoPath, candidates, rules, blockers, seen: { stamps, reach: [...new Set(reach)].sort(), basis: basisOf(task, repoPath) } };
}

function importsOf(path: string, deps: InventoryDeps): string[] {
  // Judged first, so a file the gate would refuse is never opened here.
  const gated = gateFiles([{ path, read: true, write: false, instructions: true, needed: false, why: [] }], { home: deps.home, privateDirs: deps.privateDirs, known: [], checkedOut: () => false });
  const text = gated.files[0]?.bytes.toString('utf8') ?? '';
  return [...text.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)/g)]
    .map((m) => (m[1]!.startsWith('~/') ? posix.join(deps.home, m[1]!.slice(2)) : posix.resolve(posix.dirname(path), m[1]!)))
    .filter((p) => under(deps.home, p) && isFileThere(p));
}

/** A model's proposal, held to what was collected: it may set aside a file only seen in passing, and add one of the job folder's. */
async function proposed(c: Collected, gated: Gated, deps: InventoryDeps): Promise<{ candidates: Candidate[]; why: Map<string, string>; left: string[] }> {
  const candidates = new Map<string, Found>(c.candidates);
  const why = new Map<string, string>();
  const left: string[] = [];
  const answer = await deps.agent({
    prompt: c.task.prompt,
    folder: c.followed.jobDirs[0] ?? c.followed.folder,
    commands: c.past.commands.map((x) => withoutKeys(x.argv.join(' '), c.rules.known)),
    files: gated.files.map((f) => ({
      path: f.path,
      why: f.why.join('; '),
      written: f.role === 'state',
      needed: f.needed,
      // Only the code the job runs is shown; the rest is judged by where it came from.
      ...(f.needed ? { text: withoutKeys(f.bytes.toString('utf8'), c.rules.known) } : {}),
    })),
  });
  const listed = new Set(gated.files.map((f) => f.path));
  const { jobDirs, seenText } = c.followed;
  for (const item of answer.files) {
    const found = candidates.get(item.path);
    if (found && listed.has(item.path)) {
      // What the prompt or the code names stays: left out, the job would read nothing and not notice.
      if (item.keep || found.needed || found.coded || found.write || found.instructions) why.set(item.path, item.keep ? item.why : '');
      else {
        candidates.delete(item.path);
        left.push(`Left out: ${item.path}${item.why ? ` (${item.why})` : ''}`);
      }
    } else if (!found && item.keep && posix.normalize(item.path) === item.path && jobDirs.some((dir) => under(dir, item.path)) && spells(seenText, posix.basename(item.path))) {
      candidates.set(item.path, { path: item.path, read: true, write: false, instructions: false, needed: false, coded: false, why: ['Proposed from the job folder'] });
      why.set(item.path, item.why);
    }
  }
  return { candidates: [...candidates.values()], why, left };
}

/** Whether `name` stands on its own in the text, not inside a longer word. */
const spells = (text: string, name: string): boolean =>
  name.length > 2 && new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(text);

const byRole = (files: ListedFile[], role: ListedFile['role']) => files.filter((f) => f.role === role).map((f) => f.path).sort();

export async function takeInventoryWith(scheduleId: string, deps: InventoryDeps): Promise<TakenInventory> {
  const c = await collect(scheduleId, deps);
  let gated = gateFiles([...c.candidates.values()], c.rules);
  let why = new Map<string, string>();
  let left: string[] = [];
  let failed: string | null = null;
  if (gated.files.length) {
    try {
      const proposal = await proposed(c, gated, deps);
      ({ why, left } = proposal);
      gated = gateFiles(proposal.candidates, c.rules);
    } catch {
      failed = 'The check of what it uses did not finish. Try again with Claude Code signed in on this Mac.';
    }
  }

  // Connections and queries come from the code that goes: listed here, or in the checkout.
  const going = new Set(gated.files.filter((f) => f.role !== 'state').map((f) => f.path));
  const sources = c.followed.sources.filter((f) => going.has(f.path) || c.rules.checkedOut(f.path));
  const queries: QueryRead = readQueries(sources, c.followed.runs);
  const parts: Parts = await runParts({ task: c.task, past: c.past, followed: c.followed, sources, queries, repoPath: c.repoPath, deps });

  const projects = new Set(parts.limits?.supabase?.projects ?? []);
  const listedQueries = queries.queries.filter((q) => projects.has(q.project));
  const notCovered = [...queries.notCovered];
  if (ownQueries(c.past)) notCovered.push('Past runs wrote database queries of their own: the cloud refuses any query that is not listed');
  if (/```sql/i.test(c.task.prompt)) notCovered.push('The prompt holds SQL, and only queries in code are listed');
  if ([...c.followed.shell.commands, ...c.past.commands].some((x) => x.argv.some((w) => w.includes('/database/query')))) notCovered.push('A shell command sends a query itself: only queries in code are listed');

  const files = [...byRole(gated.files, 'source'), ...byRole(gated.files, 'instructions'), ...byRole(gated.files, 'state')];
  // A folder that is also a file, or holds none of them, is no folder to start in.
  const folder = c.followed.folder && !files.includes(c.followed.folder) ? c.followed.folder : null;
  const uses: RunUses = {
    folder,
    source: byRole(gated.files, 'source'),
    instructions: byRole(gated.files, 'instructions'),
    state: byRole(gated.files, 'state'),
    limits: parts.limits,
    queries: listedQueries,
    projectKeys: c.project ? parts.projectKeys : [],
    mcp: parts.mcp,
    tools: parts.tools,
    network: parts.network,
    command: parts.command && (!folder || parts.command.cwd === folder) ? parts.command : null,
    postsTo: parts.postsTo,
  };
  const blockers = [...c.blockers, ...gated.blockers, ...parts.blockers, ...(failed ? [failed] : [])];
  if (!parseRunUses(uses, deps.home)) blockers.push('What it uses cannot be sent as it is');

  const reasons = [
    ...gated.files.map((f) => ({ item: f.path, why: [...f.why, why.get(f.path)].filter(Boolean).join('; ') })),
    ...listedQueries.map((q) => ({ item: q.text, why: 'Sent by the code' })),
    ...parts.reasons,
  ];
  return {
    project: c.project,
    uses,
    reasons,
    cannotFollow: [...new Set([...parts.cannotFollow, ...gated.left, ...left, ...c.followed.notes])],
    notCovered: [...new Set(notCovered)],
    blockers: [...new Set(blockers)],
    seen: { ...c.seen, stamps: { ...c.seen.stamps, ...Object.fromEntries(files.map((p) => [p, namedFileStamp(p)])) } },
  };
}

/** Whether a past run asked a database something in words of its own. */
function ownQueries(past: PastRuns): boolean {
  if ([...past.tools].some((t) => /execute_sql|run_sql/.test(t))) return true;
  return past.commands.some((c) => /(^|\/)psql$/.test(c.argv[0]!) || c.argv.some((w) => /^\s*(select|with|insert|update|delete)\s+\S/i.test(w)));
}

export const takeInventory: TakeInventory = (scheduleId) => takeInventoryWith(scheduleId, macInventoryDeps());

/** Whether anything it was taken from has changed since, so it should be taken again. */
export function inventoryStale(taken: Pick<TakenInventory, 'seen'>, task: ScheduledTask, repoPath: string | null): boolean {
  if (taken.seen.basis !== basisOf(task, repoPath)) return true;
  return Object.entries(taken.seen.stamps).some(([path, stamp]) => namedFileStamp(path) !== stamp);
}

/**
 * What the job's words and code reach now that they did not when `approved` was
 * taken, in words. Empty: an edit changed no more than contents, which follow
 * without asking. It reads the files again and asks no model.
 */
export async function inventoryChanges(scheduleId: string, approved: Pick<TakenInventory, 'seen'>, deps: InventoryDeps = macInventoryDeps()): Promise<string[]> {
  const now = await collect(scheduleId, deps);
  const before = new Set(approved.seen.reach);
  return now.seen.reach.filter((item) => !before.has(item)).map(inWords);
}

function inWords(item: string): string {
  const at = item.indexOf(':');
  const [kind, rest] = [item.slice(0, at), item.slice(at + 1)];
  const words: Record<string, string> = { file: 'Uses a new file', write: 'Writes a new file', site: 'Reaches a new site', key: 'Reads a new key', program: 'Runs a new program', supabase: 'Calls a new Supabase project', vercel: 'Calls a new Vercel team or project' };
  return kind === 'query' ? `Sends a new query: ${rest.slice(rest.indexOf(':') + 1)}` : `${words[kind] ?? 'New'}: ${rest}`;
}
