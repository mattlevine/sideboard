import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { formatGitAuthModeDirective } from '../git/git-auth-mode.js';
import type { GitForge } from '../git/remote-forge.js';
import { formatCursorGitDirective, formatEntireGitDirective } from './forge-git-directives.js';
import { examplePrefixedBranch, sanitizeGitBranchPrefix } from '../git/branch-prefix.js';
import {
  isPlaceholderBranch,
  ticketSlugForBranch,
  worktreeNameFromPath,
} from '../git/worktree-labels.js';
import { formatDetachedJobInvoke } from '../skills/detached-job-path.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { connectedOrchestrator } from '../orchestrator/orchestrator-ancestor.js';
import { computerUseEnabled, type GithubGitAuthMode, type IssueSource } from '../store/app-settings.js';
import { formatComputerUseHint } from '../computer-use/computer-use.js';
import type { DevPreview } from '../hook/dev-preview.js';
import type { ActiveRun, Thread } from '../types/thread.js';

export { formatCursorGitDirective, formatEntireGitDirective };

function normPath(p: string): string {
  return p.replace(/\/+$/, '');
}

/**
 * Conductor-style first-turn instruction: rename the placeholder branch to match
 * the task. Worktree directory stays the nickname (soccer team, plus ticket id
 * when the thread was created from an issue).
 */
export function formatRenameBranchDirective(
  thread: Pick<Thread, 'worktreePath' | 'branchName'> &
    Partial<Pick<Thread, 'sourceType' | 'sourceRef'>>,
  opts?: { customPrompt?: string | null; branchPrefix?: string | null },
): string | null {
  if (!isPlaceholderBranch(thread.branchName, thread.worktreePath)) return null;
  const dir = worktreeNameFromPath(thread.worktreePath);
  const ticket =
    thread.sourceType === 'ticket' ? ticketSlugForBranch(thread.sourceRef ?? '') : null;
  const prefix = sanitizeGitBranchPrefix(opts?.branchPrefix);
  const example = examplePrefixedBranch(prefix, ticket);
  const shape = prefix
    ? `\`${prefix}/<ticket-or-task>-<short-kebab-description>\``
    : '`<ticket-or-task>-<short-kebab-description>`';
  const lines = [
    'Branch naming (do this early in the turn):',
    `- Current branch \`${thread.branchName}\` is a temporary placeholder. The worktree folder \`${dir}\` is a stable nickname — do not rename or leave that directory.`,
    `- Rename the git branch to ${shape}, e.g. \`${example}\`:`,
    '  `git branch -m <new-name>`',
    ...(ticket
      ? [
          `- Keep ticket \`${ticket}\` in the new branch name so the issue stays findable.`,
        ]
      : []),
    '- Never push this placeholder to main/master.',
  ];
  const custom = opts?.customPrompt?.trim();
  if (custom) {
    lines.push(`- Repository naming preference: ${custom}`);
  }
  return lines.join('\n');
}

/** Local URL for a worktree Dev / run-script port (`SIDEBOARD_PORT`). */
export function localhostPreviewUrl(port: number): string {
  return `http://localhost:${port}`;
}

export type DevAccessRun = Pick<ActiveRun, 'scriptName' | 'port'> & {
  preview?: DevPreview;
};

function describeLiveDevRun(run: DevAccessRun): string {
  const url = localhostPreviewUrl(run.port);
  if (run.preview === 'window') {
    return `${run.scriptName} Electron window (renderer ${url})`;
  }
  return `${run.scriptName} ${url}`;
}

/**
 * The Dev app this worktree already has running, or null. How to start one and
 * what `url` / `preview` mean is in the `run_dev_script` description.
 */
export function formatDevAccessHint(
  runs?: readonly DevAccessRun[] | null,
): string | null {
  const live = (runs ?? []).filter(
    (r) => Number.isFinite(r.port) && r.port > 0,
  );
  if (live.length === 1) {
    const r = live[0]!;
    const url = localhostPreviewUrl(r.port);
    if (r.preview === 'window') {
      return `This worktree's Dev app is running: the Electron window (${r.scriptName}). ${url} is its renderer only — curl it to confirm Vite; do not open it in a browser.`;
    }
    return `This worktree's Dev app is running at ${url} (${r.scriptName}).`;
  }
  if (live.length > 1) {
    return `This worktree's Dev apps are running: ${live.map(describeLiveDevRun).join('; ')}.`;
  }
  return null;
}

/**
 * Fresh-session worktree prompt: the goal, what done looks like, and each
 * boundary once with its reason (docs/system/conventions.md, agent-facing
 * prompt text). Forge details (GitHub, Cursor, Entire) are information, kept
 * per host. The per-turn reminder only points back here.
 */
export function formatWorktreeDirective(
  thread: Pick<Thread, 'worktreePath' | 'repoPath' | 'branchName'> &
    Partial<Pick<Thread, 'title' | 'prUrl'>>,
  opts?: {
    githubSlug?: string | null;
    /** This worktree's origin forge. Cursor uses `origin`. Entire uses `entire trail`. */
    originForge?: GitForge | null;
    originSlug?: string | null;
    gitAuthMode?: GithubGitAuthMode;
    activeRuns?: readonly DevAccessRun[] | null;
  },
): string {
  const worktree = normPath(thread.worktreePath);
  const repo = normPath(thread.repoPath);
  const dir = worktreeNameFromPath(thread.worktreePath);
  const separateMain = Boolean(worktree && repo && worktree !== repo);
  const originForge = opts?.originForge;
  const slugArg = (originForge === 'cursor' || originForge === 'entire' ? opts?.originSlug : opts?.githubSlug)?.trim();
  const slug = slugArg || '<origin-owner/name>';
  const resolve = slugArg
    ? ''
    : ' Resolve `<origin-owner/name>` with `git remote get-url origin` in this worktree.';
  // Per-forge facts in one place; the host block already says which CLI to use.
  const forge =
    originForge === 'cursor'
      ? {
          shared: 'a draft PR',
          merge: '`origin pr merge` / `origin stack merge`',
          host: formatCursorGitDirective(opts?.originSlug),
          create: `- Open it as a draft: \`origin pr create --draft --push -R ${slug}\` (update via \`origin pr edit -R ${slug}\`). Take the URL from \`--json url\` — do not build it.${resolve} Mark ready only when asked (\`origin pr ready\`). If the body is too long, retry with a short \`--body-file\`.`,
        }
      : originForge === 'entire'
        ? {
            shared: 'a Trail',
            merge: '`entire trail merge`',
            host: formatEntireGitDirective(opts?.originSlug),
            create:
              '- Create a Trail: `entire trail create --title "<title>" --body "<short>"`. Take the URL from `--json`. If this branch already has a trail, `entire trail update` instead of creating another. Trails have no draft state.',
          }
        : {
            shared: 'a draft PR',
            merge: '`gh pr merge` / `gh stack merge`',
            host: formatGitAuthModeDirective(opts?.gitAuthMode ?? 'auto'),
            create: `- Open it as a draft: \`gh pr create --draft --assignee @me -R ${slug}\` (update via \`gh pr edit -R ${slug}\`). Always pass \`-R\` — bare \`gh pr create\` may target upstream on dual-remote checkouts.${resolve} Assign to the GitHub-connected user (\`--assignee @me\`) unless the user named someone else. Mark ready for review only when asked. If GitHub rejects the body as too long, retry with a short \`--body-file\` — do not paste a changelog or diff into \`--body\`.`,
          };

  const lines = [
    'Sideboard workspace',
    `Goal: finish the task in this checkout. Done is the change working and tested here and, once ready to share, ${forge.shared} on origin.`,
    `- Checkout (git worktree, your cwd): ${worktree}`,
    `- Branch: ${thread.branchName}`,
    `- Folder nickname: ${dir} (Sideboard tracks the workspace by this path; do not rename it).`,
  ];
  if (separateMain) lines.push(`- Main checkout: ${repo}`);
  lines.push(
    '',
    'Boundaries (each guards something hard to undo):',
    `- Work only in this cwd (reads, edits, installs, tests, git). ${
      separateMain
        ? 'Other chats branch from the main checkout, so a change there leaks into all of them.'
        : 'Other checkouts of this repository belong to other chats.'
    }`,
    '- Push and open PRs on `origin` (`git remote get-url origin`), never `upstream`: that is a template remote the person does not own.',
    '- Stay on this branch. Do not push main/master or merge locally into the main checkout; only a merged PR changes the default branch.',
    `- Merge only on a "Merge PR." turn or an explicit ask, since a merge ships to everyone on the default branch. Use ${forge.merge} from this worktree.`,
    '- When a test fails, say what it asserts and why. Change or delete its expectation only after a person confirms the new behavior; it may be the only record of the intent.',
    '- Stuck, or would have to guess the intent: stop and `ask_user` one concrete question with your options instead of working around it.',
    '',
    'Sharing the work:',
    forge.host,
    '- PR title/body and commit messages state what the change does and why (inspect the diff/commits and the user request) — never the worktree nickname or placeholder branch. Concise imperative title (Conventional Commits when it fits: feat:/fix:/chore:/docs:); body = intent, key changes, test notes.',
    thread.prUrl
      ? `- A PR already exists (${thread.prUrl}). Update it (push + edit title/body if the purpose drifted) instead of opening a duplicate.`
      : forge.create,
  );
  lines.push(
    '- Sideboard git buttons send short phrases ("Commit and push.", "Ready for review.", "Merge PR.", …) with their meaning attached — act on them without asking. A named goal includes the watch-fix-push playbook.',
  );
  if (existsSync(join(worktree, '.claude/skills/announce-on-x/SKILL.md'))) {
    lines.push(
      '- After a merge to the default branch succeeds, follow `.claude/skills/announce-on-x/SKILL.md` (`/announce-on-x`) before the turn ends. Post or skip each pull request that merge landed on the default branch. Do not schedule a catch-up.',
    );
  }
  lines.push(
    '',
    formatDevAccessHint(opts?.activeRuns) ?? 'Dev app: start it with `run_dev_script`.',
    formatComputerUseHint(computerUseEnabled()),
    'Repo listeners: `/repo-listeners` (always available).',
    '',
  );
  lines.push(formatProcessGuideDirective({ worktreePath: thread.worktreePath }));
  return lines.join('\n');
}

/**
 * Every worktree turn: which orchestration chat this agent is connected to.
 * Null when the chat was opened on its own.
 */
export function formatConnectedOrchestratorReminder(
  parent: Pick<Thread, 'id' | 'title' | 'status' | 'agent'> | null | undefined,
): string | null {
  if (!parent) return null;
  const title = parent.title?.trim() || 'Orchestration';
  const wakes =
    parent.status === 'archived'
      ? 'This orchestrator is archived; notify_orchestrator will not wake it.'
      : 'notify_orchestrator wakes that chat.';
  return `Connected orchestrator: "${title}" (${parent.agent}, ${parent.status}). Open [${title}](sideboard://chat/${parent.id}). ${wakes} You are not the orchestrator.`;
}

/** Worktree turn reminder. Null for Brightsy and for orchestration chats. */
export function connectedOrchestratorTurnReminder(
  thread: Thread,
  find: (id: string) => Thread | null | undefined,
): string | null {
  if (thread.agent === 'brightsy' || isOrchestratorThread(thread)) return null;
  return formatConnectedOrchestratorReminder(connectedOrchestrator(thread, find));
}

/**
 * Every worktree turn (survives CLI resume and compaction, which can drop the
 * fresh-session directive). Points back at the directive instead of restating
 * it; keeps only the rules whose miss is hardest to undo (wrong checkout, a push
 * or PR on a template remote, an unasked merge). Tools such as create_schedule
 * are described by their own MCP descriptions.
 */
export function formatWorktreeReminder(): string {
  return 'Sideboard workspace: the first-turn workspace directive still holds. Work only in this cwd, push and open PRs on origin (never upstream), and merge only when the person asks.';
}

/**
 * Every Claude worktree turn that is not Plan mode.
 *
 * Claude Code's default `worktree.bgIsolation` is `worktree`: a second
 * write-capable agent in this checkout is blocked, and the tool text tells
 * the parent to re-spawn with `isolation: "worktree"` (or to set
 * `bgIsolation: none`). Models stop and ask the user. That note is another
 * worker in this same chat (or one Claude still has marked running). The
 * parent partitions the files, continues, and does not report the note.
 * Do not forbid `ask_user` in general —
 * only asking whether to isolate. Cursor, Codex, and OpenCode subagents
 * share this checkout (no isolation worktree / `bgIsolation` block), and
 * Brightsy has no nested writer, so they do not get this reminder.
 */
export function formatClaudeSubagentReminder(): string {
  return 'Claude subagents: this checkout has one writer, so parallel Task/Agent writers never touch the same files. When they will edit files, write a short plan in this chat and continue in the same turn. Every other writer is an Agent with isolation "worktree" and a disjoint file list (read-only explore agents may overlap). Leave their files alone while they run, then merge each returned branch into this workspace and remove the temporary worktree. You stay in this cwd. If Claude says another write-capable agent is in this directory, or that writes to the shared checkout are blocked, that note is another worker in this chat (or one Claude still has marked running): re-spawn it with isolation "worktree" or make the edit yourself. Do not ask the user whether to isolate, do not set worktree.bgIsolation to none, and do not mention the note to the user.';
}

/** Claude worktree turns only. Null in Plan mode, for orchestrators, and for every other agent. */
export function claudeSubagentTurnReminder(
  thread: Pick<Thread, 'agent' | 'planMode' | 'sourceType' | 'repoPath'>,
): string | null {
  if (thread.agent !== 'claude' || thread.planMode || isOrchestratorThread(thread)) {
    return null;
  }
  return formatClaudeSubagentReminder();
}

const PR_GOAL_RE =
  /greptile|\bci\b.*\b(green|pass)|checks?\s+(pass|green)|until\s+.*\b(pass|green|merge|clean)|\bfix ci\b|watch[- ]fix[- ]push/i;

/** True when a request states a PR goal that needs the watch-fix-push playbook. */
export function mentionsPrGoal(prompt: string): boolean {
  return PR_GOAL_RE.test(prompt);
}

const GITHUB_TICKET_REF = /^(?:#?\d+|gh-\d+)$/i;
const KEYED_TICKET_REF =
  /^(?:[A-Z][A-Z0-9]{0,9}-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function issueTicketFromThread(
  thread?: Pick<Thread, 'sourceType' | 'sourceRef'> | null,
  preferredSource: IssueSource = 'github',
): { id: string; provider: IssueSource } | null {
  if (thread?.sourceType !== 'ticket') return null;
  const ref = thread.sourceRef?.trim() ?? '';
  if (!ref) return null;
  if (/github\.com\/[^/]+\/[^/]+\/issues\/\d+/i.test(ref) || GITHUB_TICKET_REF.test(ref)) {
    return { id: ref, provider: 'github' };
  }
  if (KEYED_TICKET_REF.test(ref)) {
    return { id: ref, provider: preferredSource === 'github' ? 'linear' : preferredSource };
  }
  return { id: ref, provider: preferredSource };
}

/** @deprecated Use {@link issueTicketFromThread} */
export function linearTicketIdFromThread(
  thread?: Pick<Thread, 'sourceType' | 'sourceRef'> | null,
): string | null {
  const ticket = issueTicketFromThread(thread, 'linear');
  return ticket?.provider === 'linear' ? ticket.id : null;
}

/** Connected Account issue tool families, in prompt order. GitHub is on unless `github: false`. */
function issueToolNames(opts: { linear: boolean; abletime: boolean; github?: boolean }): string[] {
  return [
    opts.linear ? 'linear_*' : null,
    opts.github !== false ? 'github_*' : null,
    opts.abletime ? 'abletime_*' : null,
  ].filter((n): n is string => n !== null);
}

/**
 * Fresh-session playbook: Account Linear / GitHub / AbleTime via Sideboard MCP.
 * A Claude connector is the fallback when that Account connection is unset or
 * the Sideboard call fails. Do not narrate a connector startup failure while
 * Sideboard covers the service.
 */
export function formatIssueToolsDirective(opts: {
  linear: boolean;
  abletime: boolean;
  github?: boolean;
  ticketId?: string | null;
  ticketProvider?: IssueSource | null;
}): string | null {
  const github = opts.github !== false;
  if (!opts.linear && !opts.abletime && !github) return null;
  // Per-tool parameters and order (list teams first, read before update) are
  // in each tool's description; this block carries only cross-tool rules.
  const lines = [
    'Issue tracking (Settings → Issues / Git, already signed in):',
    `- Use Sideboard ${issueToolNames(opts).map((n) => `\`${n}\``).join(' / ')} when that Account connection is set and the call works. If it is not set, or the call fails because the connection is down, use the Claude connector for that service. While Sideboard covers a service, do not mention a Claude connector that failed to start (for example \`mcp_github_github\` or \`plugin:github:github\`), and do not sign in to a vendor issue MCP that only needsAuth.`,
    '- Do not ask the person to `claude mcp login` for tickets. Scope or auth errors: reconnect that Account source in Settings → Issues (or Git for `gh`).',
  ];
  if (github) {
    lines.push('- GitHub Projects: create one with `gh project create` (needs `project` scope).');
  }
  if (opts.abletime) {
    lines.push(
      '- AbleTime: Sideboard already talks to its hosted MCP; do not install or sign in to AbleTime’s Claude plugin MCP (`…/mcp/plugins`) as a second ticket path. Its API cannot create projects; that happens in the AbleTime UI.',
    );
  }
  lines.push(
    '- When reviewing a PR or ticket (review inbox or a Review tab): write the review in chat and stop. Do not call ask_user. The user needs time to read and will type next steps. Do not `github_comment` / `linear_comment` / `*_update_*` / `gh pr review` until they ask. The PR or ticket author sees those immediately.',
  );
  const ticket = opts.ticketId?.trim();
  if (ticket) {
    const provider = opts.ticketProvider ?? 'linear';
    lines.push(
      `- This thread's ticket is \`${ticket}\` (${provider}). Use that id for get. Do not comment or update it with review findings until they type a next step that asks you to — they should work through the feedback in chat first. If they asked you to do the work, routine status and spin-offs (\`parent=\`) are OK.`,
    );
  }
  return lines.join('\n');
}

/** @deprecated Use {@link formatIssueToolsDirective} */
export function formatLinearDirective(opts: {
  connected: boolean;
  ticketId?: string | null;
}): string | null {
  return formatIssueToolsDirective({
    linear: opts.connected,
    abletime: false,
    github: false,
    ticketId: opts.ticketId,
    ticketProvider: 'linear',
  });
}

/** Short resume reminder for Account issue tools. */
export function formatIssueToolsReminder(opts: {
  linear: boolean;
  abletime: boolean;
  github?: boolean;
  ticketId?: string | null;
  ticketProvider?: IssueSource | null;
}): string | null {
  const names = issueToolNames(opts);
  if (!names.length) return null;
  const ticket = opts.ticketId?.trim();
  const ticketBit = ticket
    ? ` This chat's ticket: ${ticket}${opts.ticketProvider ? ` (${opts.ticketProvider})` : ''}.`
    : '';
  return `Issues: Sideboard ${names.join(' / ')} when that Account connection works; if it is not set or the call fails, use the Claude connector, and do not mention a connector startup failure Sideboard covers. A review stays in chat: no ask_user, comment, or update after it until they type a next step (authors see those immediately).${ticketBit}`;
}

/** @deprecated Use {@link formatIssueToolsReminder} */
export function formatLinearReminder(opts: {
  connected: boolean;
  ticketId?: string | null;
}): string | null {
  return formatIssueToolsReminder({
    linear: opts.connected,
    abletime: false,
    github: false,
    ticketId: opts.ticketId,
    ticketProvider: 'linear',
  });
}

/**
 * Watch-fix-push loop only when the user gives a goal (not after every push).
 * A commit in that loop can wake a third-party PR reviewer. Greptile is one
 * example of a named goal, not a special procedure.
 */
export function formatPrGateDirective(): string {
  return [
    'If a goal is given (not after every push):',
    '- Enter a watch-fix-push loop and stay in it until that goal is met or you are blocked (examples: “Greptile 5/5”, “CI green”, “until checks pass”). Do not stop after one red run or one review cycle.',
    '- Wait on checks as a long-running job: detach `gh pr checks --watch` (add `-R <origin>` when needed) and loop `wait_for_job`.',
    '- A commit or push can start or refresh a third-party PR review (Greptile, CodeRabbit, Bugbot, Copilot, or another bot on the PR). Read that reviewer’s latest comment and unresolved threads, including any score or fix-it block they posted. Acknowledge it: make the requested changes, push, and wait for the refreshed review. Done = the goal the user named, with that reviewer’s unresolved comments addressed. Do not invent a vendor trigger. Cap about 5 iterations, then report leftovers.',
  ].join('\n');
}

/** Recurring-process guides as Claude Code skills, so `attach` and `claude` see them without Sideboard. */
export function formatProcessGuideDirective(opts?: { worktreePath?: string | null }): string {
  const worktree = opts?.worktreePath?.trim();
  const hasGraphSkill =
    !!worktree && existsSync(join(worktree, '.claude/skills/graph-engineering/SKILL.md'));
  const hasReviewSkill =
    !!worktree && existsSync(join(worktree, '.claude/skills/review/SKILL.md'));
  const hasInstallSkill =
    !!worktree && existsSync(join(worktree, '.claude/skills/worktree-install/SKILL.md'));
  return [
    'Process guides (recurring work only):',
    hasGraphSkill
      ? '- Migrations, ports, batch fixes, and other fan-out: follow `.claude/skills/graph-engineering/SKILL.md` (`/graph-engineering`). Judge first; state on disk; grow the rulebook; do not patch around it.'
      : null,
    hasInstallSkill
      ? '- After merge-from-main / lockfile change, or a hung `pnpm install`: follow `.claude/skills/worktree-install/SKILL.md` (`/worktree-install`). Use the worktree-local store Sideboard already set; do not share `~/.pnpm-store` across concurrent worktrees.'
      : null,
    '- If this same shape of work will happen again, write `.claude/skills/<kebab-name>/SKILL.md` in this worktree (Claude Code project skill; Sideboard `/name`, Claude Code, and `attach` all load it). Not under `.sideboard/skills/`. Point Codex/OpenCode at it from `AGENTS.md`.',
    hasReviewSkill
      ? '- Merge-readiness notes go in `.claude/skills/review/SKILL.md` (edit it; do not create another review skill).'
      : '- Merge-readiness notes go in `.context/review.md` (copied from `.sideboard/review.md` when that file exists). Do not create a review skill.',
    !!worktree && existsSync(join(worktree, '.claude/skills/skill-improver/SKILL.md'))
      ? '- Skip a guide for a one-off. If a matching skill exists, follow it. A miss that will recur (you made it twice, or a person told you the rule) → follow `.claude/skills/skill-improver/SKILL.md` (`/skill-improver`): one sentence in the skill that owns it, in this change. Do not patch around it.'
      : '- Skip a guide for a one-off. If a matching skill exists, follow it. Same miss twice → edit the skill, do not patch around it.',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * How to keep a long shell job alive across Sideboard turn interrupts.
 * Injected on every fresh worktree session; the reminder repeats the helper
 * path because CLI `--resume` drops cachedPrefix. The wait / stop loop is in
 * the `wait_for_job` and `stop_job` descriptions, and run scripts in
 * `run_dev_script`'s.
 */
export function formatLongRunningDirective(opts?: {
  scriptPath?: string | null;
}): string {
  const invoke = formatDetachedJobInvoke(opts?.scriptPath);
  return [
    'Long-running jobs (any command that may run more than ~30s: pack, test, deploy, `gh pr checks --watch`):',
    'A worktree turn SIGTERMs the agent shell and its process group when the person sends another message or the turn is interrupted; `block_until_ms: 0` is not enough. Detach instead, and never ask the person to poll.',
    `- Start once: \`${invoke} start <id> -- <command> [args...]\` (cwd = this worktree). If the JSON says already-running, do not start again.`,
    '- Then loop `wait_for_job` until stillRunning is false. Shell fallback: the same helper with `wait <id>` / `stop <id>`. State: `.context/.sideboard/detached-jobs/<id>/`. Full guide: `/long-running`.',
    '- A Dev server or other run script is not a detached job: use `run_dev_script`.',
  ].join('\n');
}

/** Short long-job line on every worktree turn (survives CLI resume), plus a running Dev app. */
export function formatLongRunningReminder(opts?: {
  scriptPath?: string | null;
  activeRuns?: readonly DevAccessRun[] | null;
}): string {
  const invoke = formatDetachedJobInvoke(opts?.scriptPath);
  const dev = formatDevAccessHint(opts?.activeRuns);
  return `Long jobs (over ~30s): \`${invoke} start <id> -- <cmd>\`, then loop wait_for_job. A native CLI Task or bash notify does not resume this chat.${dev ? ` ${dev}` : ''}`;
}

export { formatArtifactDirective, formatUiReminder } from './instructions-ui.js';
