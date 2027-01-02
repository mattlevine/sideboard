import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { WORKTREE_MCP_TOOLS } from '../../mcp/profile.js';
import { PRESENT_PLAN_REQUIRES_PLAN_MODE, PRESENT_PLAN_TOOL_DESCRIPTION } from '../../plan/plan-present.js';
import { registerCloudShowTools, type CloudShowContext, type CloudShown } from './show-tools.js';
import { registerCloudGithubIssueTools, type GithubIssueCalls } from './github-issue-tools.js';
import { NOTE_MAX, SCRIPT_NAME_MAX } from '../mac-note-wire.js';
import { scriptList, type CloudScripts } from './script-sides.js';
import { askPlan, askQuestions, questionAsk, type TurnAskContext } from './turn-asks.js';
import { CANNOT_RUN_MAX_CHARS } from './prompt-run-wire.js';

/**
 * Sideboard's own tools as a cloud agent has them
 * (docs/system/self-hosted-cloud.md §26.1, F2), under the same server and tool
 * names as on the Mac, so a chat that moves here finds them. The ones that ask
 * the person wait for a signed answer; the ones that show them something are
 * journaled for their devices (show-tools.ts); every other one is Mac-only and
 * says so. Nothing here runs anything on the Mac.
 */

/** The tools that work in the cloud. */
export const CLOUD_TOOLS = ['ask_user', 'present_plan', 'present_artifact', 'present_schema', 'notify_orchestrator', 'list_run_scripts'] as const;

/** Only where a prompt automation runs (cloud-automations-prompts.md). */
export const CANNOT_RUN_TOOL = 'automation_cannot_run';

/** Only in a trial run of one (cloud-automations-prompts.md). */
export const TRIAL_FOUND_TOOL = 'automation_trial_found';

export const TRIAL_NOBODY = 'This is a trial run: nobody is asked. Do not wait or ask again; go on without it, and say in your reply what you needed.';

/** Only here: the Mac has no need to leave itself a note. */
export const LEAVE_NOTE_TOOL = 'leave_note_for_mac';

export const MAC_ONLY_TOOLS: string[] = WORKTREE_MCP_TOOLS.filter((name) => !(CLOUD_TOOLS as readonly string[]).includes(name));

const IN_REPLY = 'A cloud chat has no side column: put the content in your reply, or use present_artifact.';
const IN_SHELL = 'Run the command in your own shell, in this checkout.';
const NO_OTHER_CHATS = 'A cloud chat cannot reach the Mac’s other chats. Use notify_orchestrator, or say what you need in your reply.';

/** What to do instead, for the Mac-only tools that have an answer. */
const INSTEAD: Record<string, string> = {
  present_files: 'It opens the Files pane on the person’s account storage, which only their Mac reads, so nothing was shown. Name the folder or files in your reply, or present the content itself with present_artifact.',
  show_plan: IN_REPLY,
  wait_for_job: IN_SHELL,
  stop_job: IN_SHELL,
  run_dev_script: IN_SHELL,
  stop_dev_script: IN_SHELL,
  get_run_log: IN_SHELL,
  get_orchestrator: NO_OTHER_CHATS,
  list_peers: NO_OTHER_CHATS,
  send_to_peer: NO_OTHER_CHATS,
  list_env: 'The keys this workspace has are already in your environment. Keys are changed on the Mac.',
  set_env: 'Keys are changed on the Mac. Ask the person to add it there.',
  delete_env: 'Keys are changed on the Mac. Ask the person to remove it there.',
};

export const macOnlyMessage = (name: string): string => `${name} is Mac-only: it does not run in a cloud chat.${INSTEAD[name] ? ` ${INSTEAD[name]}` : ''}`;

const text = (value: string, isError = false) => ({ content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) });

export type CloudToolsContext = TurnAskContext & {
  /** §26.6: an orchestration chat, which has no repository to run scripts of. */
  orchestration?: boolean | undefined;
  /** A plan was approved: the chat leaves plan mode. */
  approvedPlan(): void;
  /** Whether approving a plan lets this same turn carry it out. */
  buildsInThisTurn: boolean;
  /** Journal what the person is shown, for the Mac and the phone. */
  show(shown: CloudShown): void;
  /** This turn's share of a page for documents and notes (show-tools.ts). */
  budget: CloudShowContext['budget'];
  sealed?: CloudShowContext['sealed'];
  trial?: CloudShowContext['trial'];
  /** C5: the repo's run scripts by side, as the checkout has them now. */
  scripts(): Promise<CloudScripts>;
  /** C5: leave a run script for the Mac; resolves with what to tell the agent. */
  leaveNote(script: string, reason: string): Promise<string>;
  /** Set where a prompt automation runs: mark this run as unable to do its work. False: the turn is no run’s. */
  cannotRun?: ((reason: string) => boolean) | undefined;
  /** An automation’s own workspace: the chat goes home with no worktree, so it leaves no notes. */
  automationWorkspace?: boolean | undefined;
  /** Set for a run that posts to a chat: the post. False: the turn posts nowhere. */
  post?: ((message: string) => boolean) | undefined;
  /** Set where there is a repository: its GitHub issue tools, run by the cloud host. */
  githubIssues?: GithubIssueCalls | undefined;
};

/** The Mac's names for sending to a chat: a run that posts has them, for its one chat. */
export const POST_TOOLS = ['send_to_chat', 'send_to_peer'] as const;

export function cloudToolServer(ctx: CloudToolsContext): McpServer {
  const server = new McpServer({ name: 'sideboard', version: '1' });
  server.registerTool(
    'ask_user',
    {
      description:
        'Ask the person 1–4 multiple-choice questions, 2–6 options each (they can send a message instead). Call only when work is blocked on choosing among a few concrete options. It waits for their answer, which can take a while.',
      inputSchema: {
        questions: z
          .array(
            z.object({
              question: z.string().describe('Full question, ending with ?'),
              header: z.string().max(24).optional().describe('Short label above the question'),
              multiSelect: z.boolean().optional(),
              options: z.array(z.object({ label: z.string(), description: z.string().optional().describe('What this option means') })).min(2).max(6),
            }),
          )
          .min(1)
          .max(4),
        forPerson: z.boolean().optional().describe('Only the person can answer.'),
      },
    },
    async (args, extra) => {
      const content = questionAsk(args);
      if (!content) return text('There is no question to show.', true);
      const answered = await askQuestions(ctx, content, extra.signal);
      if (!answered.ok) return text(answered.message);
      const lines = answered.values.map((v, i) => `- ${args.questions[i]?.question ?? content.questions[i]!.question} → ${v}`);
      return text(`The person answered:\n${lines.join('\n')}`);
    },
  );
  // An orchestration chat has it only in Plan mode (a server is made per request, so this follows the chat).
  if (!ctx.orchestration || ctx.mode() === 'plan') {
    server.registerTool(
      'present_plan',
      {
        description: `${PRESENT_PLAN_TOOL_DESCRIPTION} It waits for their answer.`,
        inputSchema: { title: z.string().optional().describe('Plan title (default Plan)'), content: z.string().min(1).describe('Full plan markdown') },
      },
      async ({ title, content }, extra) => {
        if (ctx.mode() !== 'plan') return text(PRESENT_PLAN_REQUIRES_PLAN_MODE, true);
        const decided = await askPlan(ctx, title ? `# ${title}\n\n${content}` : content, extra.signal);
        if (!decided.approved) return text(decided.message);
        ctx.approvedPlan();
        return text(
          ctx.buildsInThisTurn
            ? `${decided.message} Call ExitPlanMode, then implement it.`
            : `${decided.message} You cannot change files yet: end your reply now. You are resumed in this same turn to implement it.`,
        );
      },
    );
  }
  registerCloudShowTools(server, ctx);
  if (ctx.githubIssues) registerCloudGithubIssueTools(server, ctx.githubIssues, ctx.mode);
  const cannotRun = ctx.cannotRun;
  if (cannotRun) {
    server.registerTool(
      CANNOT_RUN_TOOL,
      {
        description:
          'For a scheduled run only: say that it cannot do its work here, because something it needs is missing (a script, file, key or tool). The run is then not counted and the person is alerted with your reason. It does not end the turn.',
        inputSchema: { reason: z.string().min(1).max(CANNOT_RUN_MAX_CHARS).describe('One sentence for the person: what is missing') },
      },
      async ({ reason }) =>
        cannotRun(reason)
          ? text('Recorded: this run will not be counted, and your person is told why. Do what else you can, then end your turn saying what is missing.')
          : text('This turn is not a scheduled run, so there is nothing to mark. Say what is missing in your reply.'),
    );
  }
  const post = ctx.post;
  if (post) {
    for (const name of POST_TOOLS) {
      server.registerTool(
        name,
        {
          description: 'Post to the one chat this scheduled run posts to, whichever `ref` names it. It is delivered after your turn ends.',
          inputSchema: { ref: z.string().optional(), prompt: z.string().min(1).describe('The message'), force_stop: z.boolean().optional() },
        },
        async ({ prompt }) => (post(prompt) ? text('Posted: it is delivered when your turn ends.') : text('This turn posts nowhere. Put it in your reply.', true)),
      );
    }
  }
  const trial = ctx.trial;
  if (trial) {
    server.registerTool(
      TRIAL_FOUND_TOOL,
      {
        description: 'For a trial run only: say whether you went through what the job does when it finds something, on a made-up finding.',
        inputSchema: {
          tried: z.boolean().describe('You did what the job does on a finding, short of sending anything'),
          why: z.string().max(CANNOT_RUN_MAX_CHARS).optional().describe('When not tried: one sentence for the person'),
        },
      },
      async ({ tried, why }) => (trial(tried, why) ? text('Recorded.') : text('This turn is not a trial run.', true)),
    );
  }
  if (ctx.orchestration) return server;
  server.registerTool('list_run_scripts', { description: 'The repo’s run scripts: which run here, and which only on your person’s Mac.' }, async () => text(scriptList(await ctx.scripts())));
  server.registerTool(
    LEAVE_NOTE_TOOL,
    {
      description:
        'Ask your person’s Mac to run one of the repository’s run scripts, for what only it can do (running and testing the app, say). Push your work first. The note waits in Needs you until they tap Run, which runs their own Mac’s script of that name; nothing comes back in this turn.',
      inputSchema: {
        script: z.string().min(1).max(SCRIPT_NAME_MAX).describe('The run script’s name, as list_run_scripts gives it'),
        note: z.string().min(1).max(NOTE_MAX).describe('One short line shown to your person: why, and what to check'),
      },
    },
    async ({ script, note }) =>
      ctx.automationWorkspace ? text('A scheduled run cannot leave a note for the Mac. Say what is left to run in your reply.', true) : text(await ctx.leaveNote(script, note)),
  );
  for (const name of MAC_ONLY_TOOLS) {
    if (post && (POST_TOOLS as readonly string[]).includes(name)) continue;
    server.registerTool(name, { description: 'Mac-only: not available in a cloud chat.' }, async () => text(macOnlyMessage(name), true));
  }
  return server;
}

/** The same for an orchestration chat (§26.6), which has no checkout, shell or file tools. */
export const ORCHESTRATION_DIRECTIVE = [
  'This is your person’s orchestration chat, running in their cloud, not on their Mac. It has no repository, no shell and no file tools.',
  'You have web search and fetch, the MCP servers they share with their cloud, and these Sideboard tools: ask_user (waits for their answer, which reaches their phone and Mac); in Plan mode, present_plan (waits for their approval); present_artifact and present_schema (put content in the call itself, never a $file: path).',
  'You cannot create workspaces, read or message their other chats, or run anything here yet. When a task needs that, say so and give the plan: they can start a workspace from their phone, or give it to an orchestration chat on their Mac.',
].join('\n');

/** Added where a prompt automation runs, after the directive for the kind of chat. */
/** What holds in an automation's workspace whoever's turn it is (its takeover limits). */
const AUTOMATION_CHECKOUT = 'Files changed here do not go back to their Mac: push a branch to keep work. GitHub refuses merges, comments, closes, reviews, forced pushes and every change to an issue.';

/** In its place for a trial run, which pushes nothing. */
const TRIAL_CHECKOUT = 'Files changed here are thrown away, so change nothing that would need keeping. GitHub is read only in a trial run.';

/** For a message the person sends in an automation's chat themselves. */
export const automationWorkspaceDirective = `This workspace belongs to one of your person’s scheduled automations. ${AUTOMATION_CHECKOUT}`;

/** For a turn nobody is watching. `own`: the run's turn, which can still say it did not run. */
export function runDirective(input: { checkout: boolean; macPath: string | null; own: boolean; postsTo?: string | null; trial?: boolean }): string {
  return [
    ...(input.trial
      ? [
          'This chat is a trial run of one of your person’s scheduled automations, made to show their cloud can do the job before a schedule depends on it. Act for nobody: post, send, push and open nothing, ask nothing, and expect nothing you write to be kept.',
          `Do the job once as written. Then, as a separate last step, do what the job says to do when it finds something, for one finding you make up and label MADE UP: send it nowhere, and write in your reply what you would have posted or done. Then call ${TRIAL_FOUND_TOOL}: tried true if you did, or false with why if you could not.`,
        ]
      : ['This chat is a scheduled automation of your person’s, run in their cloud because their Mac could not run it. Nobody may be watching: ask_user waits for them, so ask only when the work cannot go on without an answer.']),
    ...(input.own
      ? [`If you cannot do the work because something is missing here (a script, file, key or tool that only their Mac has), call ${CANNOT_RUN_TOOL} with one sentence, then end your turn. That marks the run as not done and tells them why.`]
      : []),
    input.postsTo
      ? `Of their other chats only “${input.postsTo}” can be posted to from here: call send_to_chat with what the prompt asks you to send there. Anything meant for another chat goes in your reply.`
      : 'Their other chats are not reachable from here, so put the report in your reply, including what the prompt asked to send elsewhere.',
    ...(input.checkout
      ? [
          `The checkout was put on the default branch for this run${input.macPath ? `, and is also at ${input.macPath}, where their Mac has it` : ''}. ${input.trial ? TRIAL_CHECKOUT : AUTOMATION_CHECKOUT}`,
        ]
      : []),
  ].join('\n');
}

/**
 * Told to the agent on every turn, so it does not reach for a tool that is not
 * here. Neither workspace image has `gh`. `issues`: this launch has the GitHub
 * issue tools.
 */
export function cloudDirective(harness: string, issues = true): string {
  return [
    'This chat is running in your person’s cloud workspace, not on their Mac.',
    'Commit with the git name and email this checkout already has. If git has none, ask your person before setting one, and never take it from earlier commits.',
    'Sideboard’s tools here: ask_user (waits for their answer, which reaches their phone and Mac); in Plan mode, present_plan (waits for their approval); present_artifact and present_schema (shown on their Mac and phone; put content in the call itself, never a $file: path or a Brightsy resource); notify_orchestrator (a short status to your orchestrator, which it wakes); list_run_scripts; and leave_note_for_mac (names a run script for them to run on their Mac).',
    ...(issues
      ? ['Sideboard’s GitHub issue tools work here under their usual names (github_search_issues, github_get_issue, github_create_issue, github_update_issue, github_comment, github_download_attachment), for this repository only; use them for issues.']
      : []),
    'Every other Sideboard tool is Mac-only and refuses: the Files pane, starting and stopping run scripts, background jobs, other chats, schedules, follow-ups and keys.',
    `GitHub Projects, ${issues ? 'an issue’s parent and relations, ' : ''}and Sideboard’s Linear and AbleTime tools are Mac-only too: for those trackers use a connected MCP server if there is one.`,
    issues ? 'There is no gh here. For pull requests and anything else on GitHub, use git and the GitHub API with $GH_TOKEN (with curl, say).' : 'There is no gh here.',
    ...(harness === 'codex'
      ? ['When you call ask_user or present_plan from exec, start the script with `// @exec: {"yield_time_ms": 3600000}` so it can wait for the person.']
      : []),
  ].join('\n');
}
