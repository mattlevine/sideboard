/**
 * The Mac's side of "Continue in cloud when the Mac is closed"
 * (docs/system/cloud-automations-mac.md): the inventory, the person's account
 * names and the Mac's own checks, put together as the approval screen; then the
 * signature. Nothing goes to the cloud here. The inventory has a model on this
 * Mac read the job's prompt and files, so the screen is asked for only once the
 * person has been told that and gone on.
 *
 * Only the desktop app can approve: the seal needs the command automations'
 * key, which no agent tool or CLI command loads.
 */
import type { CloudPromptPick, CloudPromptReview } from '../../ipc/cloud-prompt-types.js';
import { hasCommandSealKey, sealCloudApproval } from '../../store/command-definition.js';
import type { ConnectorCloudChoices } from '../../store/connector-cloud-choices.js';
import { promptCloudRecord, putPromptCloudRecord } from '../../store/schedule-prompt-cloud.js';
import { scheduleProjectPath } from '../../store/schedule-project.js';
import type { ScheduledTask } from '../../store/schedule-types.js';
import { formatScheduleWhen } from '../../store/schedule-when.js';
import { connectionCannotMove, type ConnectionTokens } from '../connection-tokens.js';
import { CLOUD_HARNESSES, cloudHarnessRefusal, type CloudHarnessId } from '../harnesses.js';
import { supabaseProjects, vercelProjects, vercelTeams, type AccountFetch, type AccountProject, type VercelTeam } from './account-lookup.js';
import type { InventoryAnswers, InventoryAsk } from './inventory/asks.js';
import type { InventoryDeps } from './inventory/inventory-deps.js';
import { secretContentProblem } from './inventory/secret-content.js';
import { inventoryStale, takeInventoryWith, type InventorySeen, type TakenInventory } from './inventory/take-inventory.js';
import { VERCEL_PROJECTS_MAX } from './grant.js';
import { asUpload, privateDirs } from './mac-grant.js';
import { promptAttachments, promptSpecChanges, promptSpecFrom, sealedText } from './mac-prompt-spec.js';
import { readRunFiles } from './mac-run-files.js';
import { signPromptSpec } from './prompt-spec.js';
import type { PromptAutomationSpec } from './prompt-types.js';
import { runFilesProblem } from './run-uses-spec.js';
import { connectionsOf, type RunConnection, type RunUses } from './run-uses.js';

export interface PromptApprovalDeps {
  inventory: () => InventoryDeps;
  /** Null: the settings or the vault cannot be read. */
  tokens: () => ConnectionTokens | null;
  choices: () => ConnectorCloudChoices | null;
  cloudDir: () => string;
  /** Chats a run could post to, newest first. */
  chats: () => Array<{ id: string; title: string }>;
  /** The agent a run uses when the automation names none. */
  defaultAgent: () => string;
  /** Tests: whose home folders a cloud machine can lay out. Unsaid: `/Users/<name>`. */
  copiesHome?: (home: string) => boolean;
  fetch?: AccountFetch;
}

export interface PreparedPromptRun {
  review: Omit<CloudPromptReview, 'token'>;
  /** Null while anything blocks it. */
  spec: PromptAutomationSpec | null;
  seen: InventorySeen;
  answers: InventoryAnswers;
}

const VENDOR: Record<RunConnection, string> = { supabase: 'Supabase', vercel: 'Vercel' };

/** `/Users/<name>`: a cloud machine lays the files out at their Mac paths, and only under such a home. */
const MAC_HOME = /^\/Users\/[^/]+$/;

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (parts: string[]) => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** What leaves the Mac, in short lines. */
export function leavesMac(uses: RunUses, repo: string | null, attachments: number): string[] {
  const files = uses.source.length + uses.instructions.length + uses.state.length;
  const tokens = connectionsOf(uses).map((s) => `your ${VENDOR[s]} token`);
  const sent = list(['your prompt', ...(attachments ? [count(attachments, 'attachment')] : []), ...(files ? [count(files, 'file')] : []), ...tokens]);
  return [
    `Copied to your cloud: ${sent}.`,
    ...(files ? ['Edits to those files follow on their own. Anything new it reaches waits for you.'] : []),
    ...(repo ? [`It checks out ${repo} from GitHub.`] : []),
    ...(uses.projectKeys.length ? [`It gets these keys your cloud already holds: ${uses.projectKeys.join(', ')}.`] : []),
  ];
}

export function mainRisk(uses: Pick<RunUses, 'network'>): string {
  return uses.network.mode === 'open'
    ? 'It can browse the web. It gets no Vercel, Supabase or project key, but text on a page could mislead it into sending what it reads somewhere else.'
    : 'It can reach only the approved sites, plus GitHub and its AI model. Text someone plants in what it reads can still mislead it, and copy some of it into the chat or state that comes back.';
}

/** What keeps a connection's token from going, in words; null when it may. */
export function tokenProblem(service: RunConnection, tokens: ConnectionTokens | null, choices: ConnectorCloudChoices | null): string | null {
  const vendor = VENDOR[service];
  if (!tokens || !choices) return 'Your connections can’t be read, so nothing is copied';
  const token = tokens[service];
  if (!token) return `Connect ${vendor} in Settings → Connectors`;
  if (choices.macOnly.includes(service)) return `${vendor} is set to This Mac only: turn that off in Settings → Connectors`;
  if (choices.removed.includes(service)) return `You removed ${vendor} from your cloud: share it again in Settings → Connectors`;
  return connectionCannotMove(token) ? `The ${vendor} token is a GitHub or Fly token, which never goes to your cloud` : null;
}

interface Accounts {
  vercel: CloudPromptReview['vercel'];
  supabase: CloudPromptReview['supabase'];
  /** Picked from the account for the person, to take the inventory again with. */
  filled: InventoryAnswers | null;
  problems: string[];
  /** Names by id, for the lines that say what a connection may be asked. */
  names: Map<string, string>;
}

const picks = (projects: AccountProject[], selected: readonly string[]): CloudPromptPick[] =>
  projects.map(({ id, name }) => ({ id, name, selected: selected.includes(id) })).sort((a, b) => Number(b.selected) - Number(a.selected) || a.name.localeCompare(b.name));

/** The team and projects, by name, from the connected account. A team's name and "all projects" are settled here. */
async function vercelAccount(taken: TakenInventory, answers: InventoryAnswers, token: string, fetchImpl: AccountFetch | undefined, out: Accounts): Promise<void> {
  const ask = taken.asks.find((a): a is Extract<InventoryAsk, { kind: 'vercel' }> => a.kind === 'vercel');
  const limits = taken.uses.limits?.vercel;
  const teams: VercelTeam[] = await vercelTeams(token, fetchImpl);
  const named = ask?.teamSlug ? (teams.find((t) => t.slug === ask.teamSlug) ?? null) : null;
  if (ask?.teamSlug && !named && !answers.vercel) out.problems.push(`Your connected Vercel account has no team “${ask.teamSlug}”`);
  const teamId =
    answers.vercel?.teamId ?? limits?.teamId ?? (ask?.teamSlug ? (named?.id ?? null) : (ask?.teamId ?? (teams.length === 1 ? teams[0]!.id : null)));
  const found = teamId ? await vercelProjects(token, teamId, fetchImpl) : { projects: [], more: false };
  const has = new Set(found.projects.map((p) => p.id));
  for (const p of found.projects) out.names.set(p.id, p.name);
  for (const t of teams) out.names.set(t.id, t.name);
  let selected = answers.vercel?.projects ?? limits?.projects ?? ask?.projects.filter((id) => has.has(id)) ?? [];
  // Only what the job itself says is settled for the person: its team by name, and every project of it.
  if (ask && !answers.vercel && teamId && (named || (ask.allProjects && teams.length === 1))) {
    const wanted = ask.allProjects ? found.projects.map((p) => p.id) : ask.projects.filter((id) => has.has(id));
    if (ask.allProjects && (found.more || wanted.length > VERCEL_PROJECTS_MAX)) {
      out.problems.push(`That team has more than ${VERCEL_PROJECTS_MAX} projects, and a run reads at most ${VERCEL_PROJECTS_MAX}: choose which`);
      selected = ask.projects.filter((id) => has.has(id));
    } else if (wanted.length && wanted.length <= VERCEL_PROJECTS_MAX) {
      selected = wanted;
      out.filled = { ...out.filled, vercel: { teamId, projects: wanted } };
    }
  }
  if (limits && !found.more) {
    const unknown = limits.projects.filter((id) => !has.has(id));
    if (unknown.length) out.problems.push(`The connected Vercel account’s team does not have ${unknown.join(', ')}: choose its projects`);
  }
  out.vercel = { teams: teams.map(({ id, name }) => ({ id, name })), teamId, projects: picks(found.projects, selected), max: VERCEL_PROJECTS_MAX, more: found.more };
}

async function accounts(taken: TakenInventory, answers: InventoryAnswers, tokens: ConnectionTokens | null, fetchImpl?: AccountFetch): Promise<Accounts> {
  const out: Accounts = { vercel: null, supabase: null, filled: null, problems: [], names: new Map() };
  const asks = (kind: InventoryAsk['kind']) => taken.asks.some((a) => a.kind === kind);
  if (tokens?.vercel && (asks('vercel') || taken.uses.limits?.vercel)) {
    try {
      await vercelAccount(taken, answers, tokens.vercel, fetchImpl, out);
    } catch (err) {
      out.problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  const supabase = taken.uses.limits?.supabase?.projects ?? [];
  if (tokens?.supabase && taken.supabase) {
    const { named, open } = taken.supabase;
    try {
      const found = await supabaseProjects(tokens.supabase, fetchImpl);
      for (const p of found) out.names.set(p.id, p.name);
      const has = new Set(found.map((p) => p.id));
      const unknown = supabase.filter((id) => !has.has(id));
      if (unknown.length) out.problems.push(`The connected Supabase account does not have the project ${unknown.join(', ')}`);
      out.supabase = {
        found: named.map((id) => ({ id, name: out.names.get(id) ?? id })),
        choose: open ? picks(found, answers.supabaseProject ? [answers.supabaseProject] : []) : null,
      };
    } catch (err) {
      out.problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  return out;
}

function limitLines(uses: RunUses, names: ReadonlyMap<string, string>): string[] {
  const { supabase, vercel } = uses.limits ?? {};
  const named = (ids: string[]) => ids.map((id) => names.get(id) ?? id).join(', ');
  return [
    ...(supabase ? [`Supabase: the queries below and reading logs, for ${named(supabase.projects)}.`] : []),
    ...(vercel
      ? vercel.allProjects
        ? [`Vercel: reading every project in ${names.get(vercel.teamId) ?? vercel.teamId}.`]
        : // The host adds these to a query over the whole team (host-prompt-automation-rules.ts).
          [`Vercel: reading ${named(vercel.projects)} in ${names.get(vercel.teamId) ?? vercel.teamId}. A team-wide query is sent for these projects only.`]
      : []),
  ];
}

/** Why this Mac cannot send it, besides what the inventory found. */
function cannotContinue(task: ScheduledTask, agent: string, copiesHome: boolean): string[] {
  return [
    ...(cloudHarnessRefusal(agent) ? [cloudHarnessRefusal(agent)!] : []),
    ...(task.threadId ? ['It continues one chat, which your cloud cannot do yet: set it to a new chat each time'] : []),
    ...(task.when.kind === 'ticket-assigned' ? ['Starting from an assigned ticket does not work in your cloud yet'] : []),
    ...(copiesHome ? [] : ['Your home folder is not under /Users, which your cloud cannot copy']),
  ];
}

/** Reads every file once, as it will be sent. */
function fileProblems(uses: RunUses, home: string, dirs: readonly string[]): string[] {
  try {
    const problem = runFilesProblem(uses, asUpload([...readRunFiles(uses, 'source', home, dirs), ...readRunFiles(uses, 'state', home, dirs)]));
    return problem ? [`Its files cannot be sent: ${problem}`] : [];
  } catch (err) {
    return [err instanceof Error ? err.message : String(err)];
  }
}

export async function preparePromptRun(id: string, asked: InventoryAnswers, deps: PromptApprovalDeps): Promise<PreparedPromptRun> {
  const inventory = deps.inventory();
  const task = inventory.task(id);
  if (!task) throw new Error(`Automation not found: ${id}`);
  const tokens = deps.tokens();
  // No more than a run takes, the first picked: what is shown as chosen is what is signed.
  let answers = asked.vercel ? { ...asked, vercel: { ...asked.vercel, projects: [...new Set(asked.vercel.projects)].slice(0, VERCEL_PROJECTS_MAX) } } : asked;
  let taken = await takeInventoryWith(id, inventory, answers);
  let account = await accounts(taken, answers, tokens, deps.fetch);
  if (account.filled) {
    answers = { ...answers, ...account.filled };
    taken = await takeInventoryWith(id, inventory, answers);
    account = { ...(await accounts(taken, answers, tokens, deps.fetch)), problems: account.problems };
  }
  const { uses } = taken;
  const agent = task.agent ?? deps.defaultAgent();
  const choices = deps.choices();
  const dirs = privateDirs(deps.cloudDir());
  const known = [...inventory.knownKeys(), ...Object.values(tokens ?? {})];
  const attachments = promptAttachments(task);
  const secret = secretContentProblem(Buffer.from(JSON.stringify([task.prompt, attachments])), known);
  const blockers = [
    ...new Set([
      ...cannotContinue(task, agent, (deps.copiesHome ?? ((home) => MAC_HOME.test(home)))(inventory.home)),
      ...taken.blockers,
      ...connectionsOf(uses).flatMap((service) => tokenProblem(service, tokens, choices) ?? []),
      ...account.problems,
      ...(secret ? [`Its prompt or an attachment holds ${secret}: remove it first`] : []),
      ...fileProblems(uses, inventory.home, dirs),
    ]),
  ];
  let spec: PromptAutomationSpec | null = null;
  if (!blockers.length) {
    spec = promptSpecFrom(task, { project: taken.project, uses }, { home: inventory.home, agent: agent as CloudHarnessId });
    if (!spec) blockers.push('It cannot be sent as it is: its name, prompt or a path is too long');
  }

  const why = new Map(taken.reasons.map((r) => [r.item, r.why]));
  const files = (paths: string[]) => paths.map((path) => ({ path, why: why.get(path) ?? '' }));
  const outside = new Set(taken.outsideInstructions);
  const functionNames = new Set([
    ...(answers.functions ?? []),
    ...taken.asks.flatMap((a) => (a.kind === 'functions' ? a.queries.flatMap((q) => q.calls) : [])),
  ]);
  const needing = taken.asks.flatMap((a) => (a.kind === 'functions' ? a.queries : []));
  const askedPost = taken.asks.some((a) => a.kind === 'post-chat') || Boolean(answers.postChatId);
  const accepted = new Set(answers.accepted ?? []);
  const review: PreparedPromptRun['review'] = {
    id,
    name: task.name,
    when: formatScheduleWhen(spec?.when ?? task.when),
    agent: CLOUD_HARNESSES[agent as CloudHarnessId]?.label ?? agent,
    prompt: task.prompt,
    attachments: attachments.map((a) => a.name),
    leaves: leavesMac(uses, taken.project?.repo ?? null, attachments.length),
    risk: mainRisk(uses),
    project: taken.project?.repo ?? null,
    source: files(uses.source),
    instructions: files(uses.instructions.filter((p) => !outside.has(p))),
    outside: files(uses.instructions.filter((p) => outside.has(p))),
    without: [...(answers.without ?? [])],
    state: files(uses.state),
    open: uses.network.mode === 'open',
    sites: uses.network.mode === 'sealed' ? uses.network.hosts : [],
    tools: uses.tools,
    mcp: uses.mcp,
    keys: uses.projectKeys,
    command: uses.command?.command ?? null,
    limits: limitLines(uses, account.names),
    queries: uses.queries.map(({ project, text }) => ({ project: account.names.get(project) ?? project, text })),
    unchecked: taken.unchecked.map((u) => ({ id: u.id, what: u.what, accepted: accepted.has(u.id) })),
    functions: [...functionNames].sort().map((name) => ({
      name,
      allowed: (answers.functions ?? []).includes(name),
      queries: [...needing.filter((q) => q.calls.includes(name)).map((q) => q.text), ...uses.queries.filter((q) => q.text.includes(name)).map((q) => q.text)],
    })),
    vercel: account.vercel,
    supabase: account.supabase,
    postsTo: uses.postsTo ? { chatId: uses.postsTo.chatId, title: uses.postsTo.title } : null,
    postChoices: askedPost ? deps.chats().slice(0, 50) : [],
    cannotFollow: taken.cannotFollow,
    notCovered: taken.notCovered,
    blockers,
    answers,
  };
  return { review, spec, seen: taken.seen, answers };
}

/** The person confirmed `prepared`: sign it with this Mac's key and keep it. */
export function commitPromptRun(
  prepared: PreparedPromptRun,
  signing: { device: { secretKey: string; publicKey: string }; host: string; now: number },
  deps: Pick<PromptApprovalDeps, 'inventory'>,
): void {
  if (!hasCommandSealKey()) throw new Error('Cloud runs are approved only in Sideboard.app.');
  const { spec, seen } = prepared;
  if (!spec) throw new Error('This automation cannot be switched on yet');
  const inventory = deps.inventory();
  const task = inventory.task(spec.id);
  if (!task || promptSpecChanges(spec, task, inventory.chat).length || inventoryStale({ seen }, task, scheduleProjectPath(task, inventory.chat))) {
    throw new Error('The automation or its files changed while you were reading. Nothing was approved.');
  }
  const previous = promptCloudRecord(spec.id);
  // Later than the approval before it too, stopped or not: the host may never have had that one.
  const at = Math.max(signing.now, (previous?.signedAt ?? 0) + 1);
  const approval = signPromptSpec(signing.device, { spec, host: signing.host, at });
  putPromptCloudRecord({
    id: spec.id,
    approval,
    signedAt: at,
    seal: sealCloudApproval(sealedText(approval.sig, { seen, answers: prepared.answers })),
    removed: false,
    ...(previous?.hostSpec ? { hostSpec: previous.hostSpec } : {}),
    seen,
    answers: prepared.answers,
  });
}

/** Switched off: no approval needed. The host's copy goes with the next pass. */
export function stopPromptRun(id: string): void {
  const record = promptCloudRecord(id);
  if (record) putPromptCloudRecord({ ...record, approval: null, seal: '', removed: true });
}
