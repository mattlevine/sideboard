/**
 * What a run uses besides files: its connections and their limits, project
 * keys, shared MCP servers, sites, programs, the chat it posts to and the
 * command it always runs. Each with its reason, and what cannot follow.
 */
import { posix } from 'node:path';
import type { ScheduledTask } from '../../../store/schedule-types.js';
import { CLOUD_KEY_FOR, CLOUD_TIMEOUT_MAX_MINUTES, VERCEL_PROJECTS_MAX, checkLimits } from '../grant.js';
import { runHostProblem } from '../run-uses-spec.js';
import { RUN_HOSTS_MAX, RUN_MCP_MAX, RUN_PROJECT_KEYS_MAX, RUN_TOOLS_MAX, type RunCommand, type RunPostTarget, type RunUses } from '../run-uses.js';
import type { AutomationLimits } from '../types.js';
import { connectionServiceOf } from '../../workspace/wire.js';
import type { InventoryAnswers, InventoryAsk } from './asks.js';
import { scriptOf, type Followed } from './follow-files.js';
import type { InventoryDeps } from './inventory-deps.js';
import type { PastRuns } from './past-runs.js';
import { postTarget } from './post-target.js';
import { argumentsHoldKey } from './secret-content.js';
import { hostsIn } from './source-facts.js';
import { SUPABASE_REF, type QueryRead } from './source-queries.js';
import type { SourceFile } from './source-model.js';
import { linkedVercel, VERCEL_IDS, vercelScope } from './vercel-ids.js';

export interface PartsInput {
  task: ScheduledTask;
  past: PastRuns;
  followed: Followed;
  /** Followed code that the run gets: a file left out adds nothing here. */
  sources: SourceFile[];
  queries: QueryRead;
  repoPath: string | null;
  deps: InventoryDeps;
  answers: InventoryAnswers;
}

export interface Parts {
  limits: AutomationLimits | null;
  /** Null: it uses no Supabase. `open`: its code leaves a project unnamed, so the person says one. */
  supabase: { named: string[]; open: boolean } | null;
  projectKeys: string[];
  mcp: string[];
  tools: string[];
  network: RunUses['network'];
  command: RunCommand | null;
  postsTo: RunPostTarget | null;
  reasons: { item: string; why: string }[];
  cannotFollow: string[];
  blockers: string[];
  asks: InventoryAsk[];
}

/** Programs every machine has, or that are part of the shell. */
const PLAIN = new Set(
  ('cd echo printf ls cat head tail grep rg sed awk cut sort uniq wc tr tee xargs find test true false exit export set unset source read sleep date mkdir rm cp mv ln touch chmod ' +
    'pwd env which command type kill wait trap local return shift eval exec nohup time timeout nice basename dirname realpath readlink stat du df diff cmp tar gzip gunzip zip unzip ' +
    'if then else elif fi for while do done case esac in [ [[ { } ! sh bash zsh sudo seq sha256sum shasum md5 base64 mktemp id whoami uname hostname ps').split(' '),
);
const MAC_ONLY: Record<string, string> = {
  osascript: 'Mac notifications and app control (osascript)',
  open: 'opening apps and files on the Mac (open)',
  security: 'the Keychain (security)',
  xcodebuild: 'Xcode',
  xcrun: 'Xcode and the simulator',
  say: 'speech (say)',
  pbcopy: 'the clipboard',
  pbpaste: 'the clipboard',
  launchctl: 'Mac background services (launchctl)',
  defaults: 'Mac settings (defaults)',
  mdfind: 'Spotlight search (mdfind)',
};
const SIGNED_IN = new Set(['gh', 'gcloud', 'aws', 'fly', 'flyctl', 'kubectl', 'az', 'doctl', 'heroku', 'netlify', 'stripe']);
const PLAIN_ENV = new Set(['HOME', 'PATH', 'USER', 'PWD', 'SHELL', 'TMPDIR', 'LANG', 'TERM', 'CI', 'TZ', 'HOSTNAME', 'LOGNAME']);

const unique = <T>(list: T[]) => [...new Set(list)];
const interpreter = (program: string) => posix.basename(program).replace(/^python[\d.]*$/, 'python3');

export async function runParts(input: PartsInput): Promise<Parts> {
  const { task, past, followed, sources, queries, repoPath, deps, answers } = input;
  const asks: InventoryAsk[] = [];
  const reasons: Parts['reasons'] = [];
  const cannot = new Set<string>();
  const blockers: string[] = [];
  const because = (item: string, why: string) => reasons.push({ item, why });

  // Programs.
  const programs = [
    ...past.commands.map((c) => [c.argv[0]!, 'Started in a past run'] as const),
    ...followed.shell.commands.map((c) => [c.argv[0]!, 'Started by a script'] as const),
    ...followed.facts.programs.map((p) => [p, 'Started by the code'] as const),
  ];
  const tools: string[] = [];
  const used = new Set<string>();
  for (const [program, why] of programs) {
    // A script of its own is a file, not a program the machine needs.
    if (program.includes('/') && (program.startsWith(deps.home) || program.startsWith('.'))) continue;
    const name = interpreter(program);
    used.add(name);
    if (MAC_ONLY[name]) cannot.add(`Cannot follow: ${MAC_ONLY[name]}`);
    else if (SIGNED_IN.has(name)) cannot.add(`${name} is signed in only on this Mac, so it cannot reach its service from the cloud`);
    else if (!PLAIN.has(name) && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(name) && !tools.includes(name)) {
      tools.push(name);
      because(name, why);
    }
  }
  if (tools.length > RUN_TOOLS_MAX) blockers.push(`It uses more than ${RUN_TOOLS_MAX} programs`);

  // Sites, from the code that goes and the prompt.
  const promptUrls = [...task.prompt.matchAll(/https?:\/\/[^\s'"`<>)\]]+/g)].map((m) => m[0]);
  const named = unique([
    ...sources.flatMap(hostsIn),
    ...[...promptUrls, ...past.runUrls, ...followed.shell.commands.flatMap((c) => c.argv), ...past.commands.filter((c) => c.turn < past.runTurns).flatMap((c) => c.argv)].flatMap((text) => {
      const match = /^https?:\/\/(?:[^/@]*@)?([A-Za-z0-9.-]+)/.exec(text);
      return match ? [match[1]!.toLowerCase()] : [];
    }),
  ]);
  for (const host of named) {
    if (/^(localhost|127\.|0\.0\.0\.0)/.test(host) || /\.(local|internal|lan)$/.test(host)) cannot.add(`Cannot follow: ${host} is on this Mac or its network`);
  }

  // Connections.
  const env = unique([...followed.facts.env, ...followed.shell.env]).filter((name) => /^[A-Z_][A-Za-z0-9_]*$/.test(name));
  // Every name the host takes as the vendor's API, so none is listed as an ordinary site.
  const calls = (service: 'vercel' | 'supabase') => named.some((h) => connectionServiceOf(h) === service);
  const scope = vercelScope(task.prompt, past, followed, sources);
  const needs = {
    supabase: env.includes(CLOUD_KEY_FOR.supabase) || queries.sends || used.has('supabase') || calls('supabase') || named.some((h) => h.endsWith('.supabase.co')),
    vercel: env.includes(CLOUD_KEY_FOR.vercel) || used.has('vercel') || calls('vercel') || scope.cli,
  };
  const connected = deps.connected();
  const commandText = [...past.commands.filter((c) => c.turn < past.runTurns), ...followed.shell.commands].flatMap((c) => c.argv);
  const interval = task.when.kind === 'weekly' ? 7 * 24 * 60 : 24 * 60;
  const limits: AutomationLimits = { maxRequestsPerRun: 200 };
  /** The first 50, which is all a run takes, saying how many that leaves out. */
  const taken = (ids: string[]): string[] => {
    if (ids.length > VERCEL_PROJECTS_MAX) cannot.add(`It has ${ids.length} Vercel projects and a run takes ${VERCEL_PROJECTS_MAX}: the run cannot read the other ${ids.length - VERCEL_PROJECTS_MAX}`);
    return ids.slice(0, VERCEL_PROJECTS_MAX);
  };
  let supabase: Parts['supabase'] = null;
  if (needs.supabase) {
    // Only where a word is plainly a project: any 20 letters would not do.
    const flagged = commandText.flatMap((w, i) => {
      const value = /^--project-ref=(.+)$/.exec(w)?.[1] ?? (commandText[i - 1] === '--project-ref' ? w : null);
      return value && SUPABASE_REF.test(value) ? [value] : [];
    });
    const named = unique([...queries.named, ...flagged]).sort();
    const picked = answers.supabaseProject && SUPABASE_REF.test(answers.supabaseProject) ? answers.supabaseProject : null;
    // A pick fills only what the code leaves out: it never adds to what the code names.
    const open = !named.length || queries.usedTold || queries.needProject;
    supabase = { named, open };
    const projects = unique([...queries.projects, ...flagged, ...(open && picked ? [picked] : [])]).sort();
    if (open && !picked) asks.push({ kind: 'supabase-project', why: 'Its code does not name the project a query goes to' });
    if (!projects.length) blockers.push('It uses Supabase, and no project could be read from its files');
    else if (projects.length > 10) blockers.push('It names more than 10 Supabase projects');
    else limits.supabase = { projects, settingFields: [], maxWindowMinutes: interval };
    if (!connected.supabase) blockers.push('Connect Supabase in Settings → Connectors');
    because('supabase', env.includes(CLOUD_KEY_FOR.supabase) ? 'The code reads its token' : 'The job calls Supabase');
  }
  if (needs.vercel) {
    const text = [...sources.flatMap((f) => f.tokens.map((t) => t.text)), ...commandText, task.prompt].join('\n');
    const ids = unique([...text.matchAll(VERCEL_IDS)].map((m) => m[1]!));
    // What the CLI would use where it runs: the link of the job's folders.
    const link = linkedVercel([...followed.jobDirs, followed.cwd, ...followed.shell.commands.map((c) => c.cwd), ...(repoPath ? [repoPath] : [])], deps);
    const picked = answers.vercel;
    const spelled = ids.filter((id) => id.startsWith('prj_'));
    const spelledTeam = ids.find((id) => id.startsWith('team_'));
    const teamId = picked?.teamId ?? spelledTeam ?? link.teamId;
    const projects = unique(picked ? picked.projects : spelled.length ? spelled : link.projects).sort();
    const fromLink = !picked && ((!spelled.length && link.projects.length > 0) || (teamId !== null && teamId === link.teamId));
    // What the CLI is told overrides a link, and only the account knows what a team's name and "all" stand for.
    const confirm = !picked && (scope.all || (scope.slug !== null && !spelledTeam));
    if (!teamId || !projects.length || confirm) {
      blockers.push('It uses Vercel: choose its team and projects');
      const printed = [...past.printed];
      const named = scope.slug ? `team “${scope.slug}”` : 'its team';
      asks.push({
        kind: 'vercel',
        why: confirm
          ? `It calls Vercel as ${named}${scope.all ? ', all projects' : ''}: confirm it from your connected account${scope.all ? '. The run reads only the projects you choose' : ''}`
          : 'No team and project id is in its files, commands or a .vercel link: pick them from your connected account',
        // A link's team may not be the one the CLI is told.
        teamId: scope.slug ? (spelledTeam ?? null) : (teamId ?? printed.find((id) => id.startsWith('team_')) ?? null),
        projects: taken(unique([...projects, ...printed.filter((id) => id.startsWith('prj_'))]).sort()),
        teamSlug: scope.slug,
        allProjects: scope.all,
      });
    } else {
      limits.vercel = { teamId, projects: taken(projects), maxWindowMinutes: interval };
      // The host narrows a query over the whole team to these (host-prompt-automation-rules.ts).
      if (scope.all) cannot.add(`It asks Vercel for all projects: the run reads only the ${limits.vercel.projects.length} chosen`);
    }
    if (!connected.vercel) blockers.push('Connect Vercel in Settings → Connectors');
    const how = env.includes(CLOUD_KEY_FOR.vercel) ? 'The code reads its token' : 'The job calls Vercel';
    because('vercel', fromLink ? `${how}; ids from ${link.from.join(', ')}` : how);
  }
  let checked: AutomationLimits | null = null;
  if (limits.supabase || limits.vercel) {
    const keys = (['supabase', 'vercel'] as const).filter((s) => limits[s]).map((s) => CLOUD_KEY_FOR[s]);
    try {
      checked = checkLimits(limits, keys);
    } catch (err) {
      blockers.push(err instanceof Error ? err.message : String(err));
    }
  }

  // Keys by name.
  const connectionKeys = new Set<string>(Object.values(CLOUD_KEY_FOR));
  const cloudKeys = new Set(repoPath ? deps.cloudKeys(repoPath) : []);
  const saved = new Set(deps.savedKeyNames());
  const projectKeys: string[] = [];
  for (const name of env) {
    if (connectionKeys.has(name) || PLAIN_ENV.has(name)) continue;
    if (cloudKeys.has(name)) {
      projectKeys.push(name);
      because(name, 'Read by the code, and in your cloud as a cloud-only key');
    } else if (saved.has(name)) cannot.add(`The key ${name} is on this Mac only${repoPath ? '; mark it a cloud-only key of the project to send it' : ''}`);
    else cannot.add(`The code reads ${name}, which your cloud will not have`);
  }
  if (projectKeys.length > RUN_PROJECT_KEYS_MAX) blockers.push(`It reads more than ${RUN_PROJECT_KEYS_MAX} project keys`);

  // Tools that are not programs.
  const servers = deps.mcpServers();
  const mcp: string[] = [];
  const plain = (name: string) => name.replace(/[^A-Za-z0-9_-]+/g, '_').toLowerCase();
  let web = false;
  for (const tool of past.tools) {
    // A reply's own tools are not the job's: they are reported, and not handed to the run.
    if (!past.runTools.has(tool)) {
      if (tool.startsWith('mcp__') && !tool.startsWith('mcp__sideboard')) cannot.add(`A reply used ${tool.split('__')[1]}, which the job itself did not: it is not included`);
      continue;
    }
    if (/^(WebFetch|WebSearch|web_search|web_fetch)$/i.test(tool)) web = true;
    else if (/computer_use|^computer$/.test(tool)) cannot.add('Cannot follow: computer use');
    else if (tool.startsWith('mcp__')) {
      const server = tool.split('__')[1] ?? '';
      if (server.startsWith('claude-in-chrome') || server === 'Claude_Browser') cannot.add('Cannot follow: the browser');
      else if (server.startsWith('claude_ai_')) cannot.add(`Cannot follow: the claude.ai connector ${server.slice('claude_ai_'.length)}`);
      else if (server.startsWith('sideboard')) {
        if (/__(create_workspace|start_orchestration|create_schedule|update_schedule|run_dev_script|archive_workspace)$/.test(tool)) {
          cannot.add('Cannot follow: opening or steering workspaces and automations from a run');
        }
      } else {
        const found = servers.find((s) => plain(s.name) === plain(server));
        if (found?.shared) {
          if (!mcp.includes(found.id)) {
            mcp.push(found.id);
            because(found.id, `Used in a past run (${found.name})`);
          }
        } else cannot.add(`The MCP server ${found?.name ?? server} is not in your cloud`);
      }
    }
  }
  if (mcp.length > RUN_MCP_MAX) blockers.push(`It uses more than ${RUN_MCP_MAX} MCP servers`);

  // The network. A run that can read data is sealed; only one that reads none may browse.
  const readsData = Boolean(checked) || projectKeys.length > 0 || mcp.length > 0 || needs.supabase || needs.vercel;
  let network: RunUses['network'];
  if (web && !readsData) network = { mode: 'open' };
  else {
    const hosts = named.filter((h) => runHostProblem(h) === null && !connectionServiceOf(h)).sort();
    if (hosts.length > RUN_HOSTS_MAX) blockers.push(`It names more than ${RUN_HOSTS_MAX} sites`);
    network = { mode: 'sealed', hosts: hosts.slice(0, RUN_HOSTS_MAX) };
    for (const host of network.hosts) because(host, 'An address in the job or its code');
    if (web) cannot.add('Web search and web pages are off in the cloud, because this run reads your data');
  }

  const posted = postTarget({
    task,
    past,
    code: `${followed.seenText}\n${commandText.join(' ')}`,
    chat: deps.chat,
    picked: answers.postChatId,
  });
  for (const note of posted.cannot) cannot.add(note);
  blockers.push(...posted.blockers);
  if (posted.ask) asks.push(posted.ask);
  if (posted.postsTo) because(posted.postsTo.chatId, posted.why);
  const fixed = fixedCommand(input);
  const holdsKey = fixed !== null && argumentsHoldKey(fixed.command.split(' '), deps.knownKeys());
  if (holdsKey) cannot.add('Its command carries what may be a key, so no command is fixed for it');

  return {
    limits: checked,
    supabase,
    projectKeys: projectKeys.slice(0, RUN_PROJECT_KEYS_MAX),
    mcp: mcp.slice(0, RUN_MCP_MAX),
    tools: tools.slice(0, RUN_TOOLS_MAX).sort(),
    network,
    command: holdsKey ? null : fixed,
    postsTo: posted.postsTo,
    reasons,
    cannotFollow: [...cannot],
    blockers,
    asks,
  };
}

/** The one command every run started with, when it is a plain program and its arguments. */
function fixedCommand({ past, followed, deps }: PartsInput): RunCommand | null {
  const first = past.firstCommands.filter((c) => c.turn < past.runTurns);
  if (first.length < 2 || first.length !== past.runTurns) return null;
  const same = new Set(first.map((c) => JSON.stringify([c.argv, c.cwd])));
  const { argv, cwd } = first[0]!;
  const script = scriptOf(first[0]!, deps.home);
  if (same.size !== 1 || !script || !followed.runs.has(script) || argv.some((w) => !/^[\w@%+=:,./-]+$/.test(w))) return null;
  return { command: argv.join(' '), cwd, timeoutMinutes: CLOUD_TIMEOUT_MAX_MINUTES };
}
