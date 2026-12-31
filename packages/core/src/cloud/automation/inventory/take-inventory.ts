/**
 * The Mac's inventory of a prompt automation
 * (docs/system/cloud-automations-inventory.md): what its job uses, worked out
 * so the person does not have to describe it. It reads past runs and follows
 * the files they name, has a model propose with a reason for each, and holds
 * that to the code gate. It sends nothing to the cloud and runs none of the
 * job's code; the model is sent the job's prompt, commands and code.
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
import type { InventorySeen, PromptProject } from '../prompt-types.js';
import type { InventoryAnswers, InventoryAsk } from './asks.js';
import { gateFiles, isFileThere, passing, type Candidate, type Gated, type GateRules, type ListedFile } from './file-gate.js';
import { followFiles, under, type Followed, type Found } from './follow-files.js';
import { agentHome, macInventoryDeps, type InventoryDeps } from './inventory-deps.js';
import { readPastRuns, type PastRuns } from './past-runs.js';
import { runParts, type Parts } from './run-parts.js';
import { secretContentProblem, withoutKeys } from './secret-content.js';
import { readsLogSource } from './source-logs.js';
import { readQueries, unchecked, type QueryRead, type Unchecked } from './source-queries.js';
import { linkedVercel, VERCEL_IDS, vercelScope } from './vercel-ids.js';

export type { InventorySeen };

/** A `RunInventory`, with what the approval screen asks and shows apart, and what tells later whether it holds. */
export interface TakenInventory extends RunInventory {
  /** What only the person can say; taken again with the answers. */
  asks: InventoryAsk[];
  /** Queries the run cannot send: shown apart from `notCovered`'s notes, and switched on only once accepted. */
  unchecked: Unchecked[];
  /** The Supabase projects its code names, and whether the person has one to say. */
  supabase: Parts['supabase'];
  /** Listed instruction and memory files from outside the job's folder: shown apart, and `without` removes them. */
  outsideInstructions: string[];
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
  /** The job's own: its folder, and the project's checkout. */
  own: (path: string) => boolean;
  /** Query, or what one that cannot be sent is, by the name `seen.reach` gives it: the text itself is not kept there. */
  queryTexts: Map<string, string>;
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

async function collect(scheduleId: string, deps: InventoryDeps, answers: InventoryAnswers = {}, keep?: InventorySeen['analyzed']): Promise<Collected> {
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
  const followed = followFiles({ prompt: task.prompt, past, projectPath: repoPath, home, privateDirs: deps.privateDirs, keep });
  if (!past.runs) blockers.push('Run it on this Mac first: what it uses is read from its runs');

  const own = (path: string) => followed.jobDirs.some((dir) => under(dir, path)) || (repoPath !== null && under(repoPath, path));
  const candidates = new Map(followed.candidates);
  // One the person removed goes, with what only it loads; one the job's code opens stays.
  const without = new Set((answers.without ?? []).filter((p) => !own(p) && !followed.candidates.get(p)?.coded));
  for (const path of without) candidates.delete(path);
  for (const { path, why } of instructionFiles(task, past, followed, deps)) {
    if (without.has(path)) continue;
    const had = candidates.get(path);
    candidates.set(path, { read: true, write: false, needed: false, ...had, path, instructions: true, coded: true, why: [why] });
  }
  for (const path of keep?.instructions ?? []) {
    if (candidates.get(path)?.instructions || without.has(path) || !isFileThere(path)) continue;
    candidates.set(path, { path, read: true, write: false, needed: false, instructions: true, coded: true, why: ['Approved before'] });
  }
  // `@path` in an instruction file loads another with it.
  for (const c of [...candidates.values()].filter((x) => x.instructions)) {
    for (const path of importsOf(c.path, deps)) {
      if (!candidates.has(path) && !without.has(path)) candidates.set(path, { path, read: true, write: false, needed: false, instructions: true, coded: true, why: [`Loaded by ${posix.basename(c.path)}`] });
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
  const queryTexts = new Map([...queries.queries, ...queries.needCalls].map((q) => [`query:${q.project}:${sha256B64url(utf8(q.text))}`, q.text]));
  const link = linkedVercel([...followed.jobDirs, followed.cwd, ...(repoPath ? [repoPath] : [])], deps);
  const lost = new Map(queries.unchecked.map((u) => [`unchecked:${u.id}`, u.what]));
  for (const [key, what] of lost) queryTexts.set(key, what);
  const scope = vercelScope(task.prompt, past, followed, followed.sources);
  const reach = [
    ...coded,
    ...[...candidates.values()].filter((c) => c.instructions).map((c) => `file:${c.path}`),
    ...followed.sources.flatMap((f) => f.tokens.flatMap((t) => (t.kind === 'str' ? [...t.text.matchAll(VERCEL_IDS)].map((m) => `vercel:${m[1]}`) : []))),
    ...[...(link.teamId ? [link.teamId] : []), ...link.projects].map((id) => `vercel:${id}`),
    ...[...followed.runs].map((p) => `file:${p}`),
    ...followed.facts.hosts.map((h) => `site:${h}`),
    ...[...followed.facts.env, ...followed.shell.env].map((e) => `key:${e}`),
    ...followed.facts.programs.map((p) => `program:${p}`),
    ...queryTexts.keys(),
    ...(scope.slug ? [`vercel:team ${scope.slug}`] : []),
    ...(scope.all ? ['vercel:all projects'] : []),
    ...queries.projects.map((p) => `supabase:${p}`),
  ];
  // A file the job writes changes with every run: that is not a change to what it uses.
  const written = new Set([...candidates.values()].filter((c) => c.write && !c.needed && !c.instructions).map((c) => c.path));
  const stamps = Object.fromEntries(Object.entries({ ...followed.stamps, ...Object.fromEntries(link.from.map((p) => [p, namedFileStamp(p)])) }).filter(([path]) => !written.has(path)));
  const analyzed = {
    cwd: followed.cwd,
    read: followed.read,
    runs: [...followed.runs].sort(),
    instructions: [...candidates.values()].filter((c) => c.instructions).map((c) => c.path).sort(),
  };
  return { task, past, followed, project, repoPath, candidates, rules, blockers, own, queryTexts, seen: { stamps, reach: [...new Set(reach)].sort(), basis: basisOf(task, repoPath), analyzed } };
}

function importsOf(path: string, deps: InventoryDeps): string[] {
  // Judged first, so a file the gate would refuse is never opened here.
  const gated = gateFiles([{ path, read: true, write: false, instructions: true, needed: false, why: [] }], { home: deps.home, privateDirs: deps.privateDirs, known: [], checkedOut: () => false });
  const text = gated.files[0]?.bytes.toString('utf8') ?? '';
  return [...text.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)/g)]
    .map((m) => (m[1]!.startsWith('~/') ? posix.join(deps.home, m[1]!.slice(2)) : posix.resolve(posix.dirname(path), m[1]!)))
    .filter((p) => under(deps.home, p) && isFileThere(p));
}

interface Proposed {
  candidates: Candidate[];
  why: Map<string, string>;
  /** Files of passing interest it kept. */
  kept: Set<string>;
  /** Its words for one it did not. */
  dropped: Map<string, string>;
}

/** A model's proposal, held to what was collected: it keeps or sets aside what was only seen in passing, and may add a file of the job folder. */
async function proposed(c: Collected, gated: Gated, deps: InventoryDeps): Promise<Proposed> {
  const candidates = new Map<string, Found>(c.candidates);
  const out: Proposed = { candidates: [], why: new Map(), kept: new Set(), dropped: new Map() };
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
      // What the prompt or the code needs stays, whatever is said.
      if (item.keep) {
        out.kept.add(item.path);
        out.why.set(item.path, item.why);
      } else out.dropped.set(item.path, item.why);
    } else if (!found && item.keep && posix.normalize(item.path) === item.path && jobDirs.some((dir) => under(dir, item.path)) && spells(seenText, posix.basename(item.path))) {
      candidates.set(item.path, { path: item.path, read: true, write: false, instructions: false, needed: false, coded: false, why: ['Proposed from the job folder'] });
      out.kept.add(item.path);
      out.why.set(item.path, item.why);
    }
  }
  out.candidates = [...candidates.values()];
  return out;
}

/** Whether `name` stands on its own in the text, not inside a longer word. */
const spells = (text: string, name: string): boolean =>
  name.length > 2 && new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(text);

const byRole = (files: ListedFile[], role: ListedFile['role']) => files.filter((f) => f.role === role).map((f) => f.path).sort();

export async function takeInventoryWith(scheduleId: string, deps: InventoryDeps, answers: InventoryAnswers = {}): Promise<TakenInventory> {
  const c = await collect(scheduleId, deps, answers);
  let gated = gateFiles([...c.candidates.values()], c.rules);
  let proposal: Proposed | null = null;
  let failed: string | null = null;
  if (gated.files.length) {
    try {
      proposal = await proposed(c, gated, deps);
    } catch {
      failed = 'The check of what it uses did not finish. Try again with Claude Code signed in on this Mac.';
    }
  }
  // Without a word to keep it, a file only seen in passing is left out, and takes none of what a run may carry.
  const candidates = proposal?.candidates ?? [...c.candidates.values()];
  const dropped = candidates.filter((f) => passing(f) && !proposal?.kept.has(f.path));
  gated = gateFiles(candidates.filter((f) => !dropped.includes(f)), c.rules);
  const leftOut = dropped.flatMap((f) => {
    // One the gate would refuse anyway says why it does.
    const alone = gateFiles([f], c.rules);
    return alone.files.length ? [`Left out: ${f.path} (${proposal?.dropped.get(f.path) || 'the check did not keep it'})`] : alone.left;
  });

  // Connections and queries come from the code that goes: listed here, or in the checkout.
  const going = new Set(gated.files.filter((f) => f.role !== 'state').map((f) => f.path));
  const sources = c.followed.sources.filter((f) => going.has(f.path) || c.rules.checkedOut(f.path));
  const read: QueryRead = readQueries(sources, c.followed.runs, { functions: answers.functions, project: answers.supabaseProject });
  // A query holding a key is never listed, wherever its text came from.
  const keyed = (q: { text: string }) => secretContentProblem(Buffer.from(q.text), c.rules.known) !== null;
  const queries: QueryRead = { ...read, queries: read.queries.filter((q) => !keyed(q)), needCalls: read.needCalls.filter((q) => !keyed(q)) };
  const parts: Parts = await runParts({ task: c.task, past: c.past, followed: c.followed, sources, queries, repoPath: c.repoPath, deps, answers });

  const projects = new Set(parts.limits?.supabase?.projects ?? []);
  const listedQueries = queries.queries.filter((q) => projects.has(q.project));
  const lost = [...queries.unchecked, ...unlisted(c, read.queries.some(keyed))];
  const notCovered = [...queries.notCovered, ...lost.slice(queries.unchecked.length).map((u) => u.what)];
  const asks = [...parts.asks];
  if (queries.needCalls.length) asks.push({ kind: 'functions', why: 'These queries call functions of your project, which may change data', queries: queries.needCalls });
  const accepted = new Set(answers.accepted ?? []);
  const unaccepted = lost.filter((u) => !accepted.has(u.id));
  if (unaccepted.length) asks.push({ kind: 'unchecked', why: 'The cloud run would go without what these queries check', queries: unaccepted });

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
  const blockers = [...c.blockers, ...c.followed.blockers, ...gated.blockers, ...parts.blockers, ...(failed ? [failed] : [])];
  if (unaccepted.length) blockers.push('Some database queries of its job would not be sent in the cloud: accept that to switch it on');
  if (!parseRunUses(uses, deps.home)) blockers.push('What it uses cannot be sent as it is');

  const reasons = [
    ...gated.files.map((f) => ({ item: f.path, why: [...f.why, proposal?.why.get(f.path)].filter(Boolean).join('; ') })),
    ...listedQueries.map((q) => ({ item: q.text, why: 'Sent by the code' })),
    ...parts.reasons,
  ];
  const gone = c.past.gone ? [`${c.past.gone} past ${c.past.gone === 1 ? 'run' : 'runs'} could not be read, their chats being gone: what only they used may be missing`] : [];
  // Stamped as listed, except what a run itself writes.
  const stamped = gated.files.filter((f) => f.role !== 'state' && !(f.write && !f.needed && !f.instructions)).map((f) => f.path);
  return {
    project: c.project,
    uses,
    reasons,
    cannotFollow: [...new Set([...gone, ...parts.cannotFollow, ...gated.left, ...leftOut, ...c.followed.notes])],
    notCovered: [...new Set(notCovered)],
    blockers: [...new Set(blockers)],
    asks,
    supabase: parts.supabase,
    unchecked: lost,
    outsideInstructions: uses.instructions.filter((p) => !c.own(p)),
    seen: { ...c.seen, stamps: { ...c.seen.stamps, ...Object.fromEntries(stamped.map((p) => [p, namedFileStamp(p)])) } },
  };
}

/** Queries the job sends another way than through code that can be listed. */
function unlisted(c: Collected, keyed: boolean): Unchecked[] {
  const out: string[] = [];
  if (keyed) out.push('A query holding what looks like a key is left out');
  if (ownQueries(c.past)) out.push('Past runs wrote database queries of their own: the cloud refuses any query that is not listed');
  const blocks = [...c.task.prompt.matchAll(/```sql([\s\S]*?)(```|$)/gi)];
  if (blocks.some((m) => !readsLogSource(m[1]!))) out.push('The prompt holds SQL, and only queries in code are listed');
  if ([...c.followed.shell.commands, ...c.past.commands].some((x) => x.argv.some((w) => w.includes('/database/query')))) out.push('A shell command sends a query itself: only queries in code are listed');
  return out.map((what) => unchecked(what));
}

/** Whether a past run asked a database something in words of its own. */
function ownQueries(past: PastRuns): boolean {
  if ([...past.tools].some((t) => /execute_sql|run_sql/.test(t))) return true;
  return past.commands.some((c) => /(^|\/)psql$/.test(c.argv[0]!) || c.argv.some((w) => /^\s*(select|with|insert|update|delete)\s+\S/i.test(w)));
}

export const takeInventory = ((scheduleId: string, answers?: InventoryAnswers) => takeInventoryWith(scheduleId, macInventoryDeps(), answers)) satisfies TakeInventory;

/** Whether anything it was taken from has changed since, so it should be taken again. */
export function inventoryStale(taken: Pick<TakenInventory, 'seen'>, task: ScheduledTask, repoPath: string | null): boolean {
  if (taken.seen.basis !== basisOf(task, repoPath)) return true;
  return Object.entries(taken.seen.stamps).some(([path, stamp]) => namedFileStamp(path) !== stamp);
}

/**
 * What the job's words and code reach now that they did not when `approved` was
 * taken, in words. Empty: an edit changed no more than contents, which follow
 * without asking. It reads the files again and asks no model. A file the
 * approval read and this cannot is reported too: what it reaches is not known.
 */
export async function inventoryChanges(
  scheduleId: string,
  approved: Pick<TakenInventory, 'seen'>,
  deps: InventoryDeps = macInventoryDeps(),
  /** As the approval was taken: a file the person left out is not one it newly reaches. */
  answers: InventoryAnswers = {},
): Promise<string[]> {
  const { analyzed, reach } = approved.seen;
  const now = await collect(scheduleId, deps, answers, analyzed);
  const before = new Set(reach);
  const read = new Set(now.followed.read);
  return [
    ...now.seen.reach.filter((item) => !before.has(item)).map((item) => inWords(item, now.queryTexts)),
    ...(analyzed?.read ?? []).filter((path) => isFileThere(path) && !read.has(path)).map((path) => `Can no longer be checked: ${path}`),
  ];
}

function inWords(item: string, queries: ReadonlyMap<string, string>): string {
  const at = item.indexOf(':');
  const [kind, rest] = [item.slice(0, at), item.slice(at + 1)];
  const words: Record<string, string> = { file: 'Uses a new file', write: 'Writes a new file', site: 'Reaches a new site', key: 'Reads a new key', program: 'Runs a new program', supabase: 'Calls a new Supabase project', vercel: 'Calls a new Vercel team or project' };
  if (kind === 'unchecked') return `A query the cloud run would go without: ${withoutKeys(queries.get(item) ?? '')}`;
  return kind === 'query' ? `Sends a new query: ${withoutKeys(queries.get(item) ?? '')}` : `${words[kind] ?? 'New'}: ${rest}`;
}
