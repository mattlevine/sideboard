import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { WORKTREE_MCP_TOOLS } from '../../mcp/profile.js';
import { PRESENT_PLAN_REQUIRES_PLAN_MODE, PRESENT_PLAN_TOOL_DESCRIPTION } from '../../plan/plan-present.js';
import { registerCloudShowTools, type CloudShowContext, type CloudShown } from './show-tools.js';
import { NOTE_MAX, SCRIPT_NAME_MAX } from '../mac-note-wire.js';
import { scriptList, type CloudScripts } from './script-sides.js';
import { askPlan, askQuestions, questionAsk, type TurnAskContext } from './turn-asks.js';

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
  /** C5: the repo's run scripts by side, as the checkout has them now. */
  scripts(): Promise<CloudScripts>;
  /** C5: leave a run script for the Mac; resolves with what to tell the agent. */
  leaveNote(script: string, reason: string): Promise<string>;
};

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
    async ({ script, note }) => text(await ctx.leaveNote(script, note)),
  );
  for (const name of MAC_ONLY_TOOLS) {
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

/** Told to the agent on every turn, so it does not reach for a tool that is not here. */
export function cloudDirective(harness: string): string {
  return [
    'This chat is running in your person’s cloud workspace, not on their Mac.',
    'Commit with the git name and email this checkout already has. If git has none, ask your person before setting one, and never take it from earlier commits.',
    'Sideboard’s tools here: ask_user (waits for their answer, which reaches their phone and Mac); in Plan mode, present_plan (waits for their approval); present_artifact and present_schema (shown on their Mac and phone; put content in the call itself, never a $file: path or a Brightsy resource); notify_orchestrator (a short status to your orchestrator, which it wakes); list_run_scripts; and leave_note_for_mac (names a run script for them to run on their Mac).',
    'Every other Sideboard tool is Mac-only and refuses: the Files pane, starting and stopping run scripts, background jobs, other chats, schedules, follow-ups and keys.',
    'Sideboard’s GitHub, Linear and AbleTime tools are Mac-only too: use git and gh, or a connected MCP server.',
    ...(harness === 'codex'
      ? ['When you call ask_user or present_plan from exec, start the script with `// @exec: {"yield_time_ms": 3600000}` so it can wait for the person.']
      : []),
  ].join('\n');
}
