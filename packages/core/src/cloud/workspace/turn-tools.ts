import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { permissionMode } from '../../agents/types.js';
import type { Thread } from '../../types/thread.js';
import { IMPLEMENT_PLAN } from './answered.js';
import type { AgentProcess } from './agent-spawner.js';
import type { AskDesk } from './ask-desk.js';
import { ASK_HOLD_MS } from './ask-desk.js';
import { withClaudeControl } from './claude-control.js';
import type { GithubIssueBridge } from './github-issue-tools.js';
import { cloudDirective, cloudToolServer, ORCHESTRATION_DIRECTIVE, automationWorkspaceDirective, runDirective, TRIAL_NOBODY, type CloudToolsContext } from './cloud-tools.js';
import type { PromptRunTurns } from './prompt-run.js';
import type { PromptAutomationRef } from './wire.js';
import type { CloudScripts } from './script-sides.js';
import { cloudCanUseTool } from './turn-asks.js';
import type { CloudShown, ShowBudget } from './show-tools.js';

/**
 * What one launch of a cloud agent gets to reach its person
 * (docs/system/self-hosted-cloud.md §26.1, F2): Sideboard's MCP server on
 * loopback, with a bearer that dies with the launch; for Claude, the permission
 * channel on its own stdin and stdout; and the sentence that says what is here.
 */

const BEARER_ENV = 'SIDEBOARD_CLOUD_TOOLS_BEARER';
/** How long a harness waits on one tool call: longer than the desk holds an ask. */
const TOOL_WAIT_MS = ASK_HOLD_MS + 5 * 60_000;
const MAX_REQUEST_BYTES = 1024 * 1024;

export type LaunchTools = {
  mcpArgs: string[];
  mcpNames: string[];
  env: Record<string, string>;
  directive: string;
  /** Claude: the process with its permission channel answered; the prompt goes to it here, not on the command line. */
  control?: (proc: AgentProcess, prompt: string) => AgentProcess;
  /** Codex: what to resume the session with, once, when a plan was approved in this launch. */
  followUp?: () => string | null;
  close(): void;
};

/** `bearer`: the launch's own, which stays with this host; its calls to the cloud host carry it. */
export type TurnTools = { open(thread: Thread, launch: { bearer: string }): Promise<LaunchTools> };

export type TurnToolsDeps = {
  desk: AskDesk;
  /** §26.6: these turns are an orchestration chat's. */
  orchestration?: boolean | undefined;
  /** This workspace has a repository's checkout. */
  checkout?: boolean | undefined;
  /** A prompt automation runs in this workspace (`boot.promptAutomation`). */
  automation?: PromptAutomationRef | undefined;
  /** The run a chat's turn carries. */
  runs: Pick<PromptRunTurns, 'isRun' | 'cannot' | 'runOf' | 'post' | 'postsTo' | 'trial'>;
  /** The chat's record as it stands now. */
  thread(chatId: string): Thread | null;
  leavePlanMode(chatId: string): void;
  show(chatId: string, shown: CloudShown): void;
  /** C5: the run scripts by side, what a turn is told of them, and a note left for the Mac. */
  scripts(): Promise<CloudScripts>;
  briefing(opts: { notes: boolean }): Promise<string>;
  leaveNote(chatId: string, script: string, reason: string): Promise<string>;
  /** Sideboard's GitHub issue tools, for a workspace that has a repository. */
  githubIssues?: GithubIssueBridge | undefined;
};

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_REQUEST_BYTES) throw new Error('request too large');
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

export class CloudTurnTools implements TurnTools {
  private readonly launches = new Map<string, CloudToolsContext>();
  private server: Promise<{ server: Server; url: string }> | null = null;
  /** What each chat's running turn has shown, over all its launches. */
  private readonly shown = new Map<string, ShowBudget>();

  turnEnded(chatId: string): void {
    this.shown.delete(chatId);
  }

  constructor(private readonly deps: TurnToolsDeps) {}

  private listen(): Promise<{ server: Server; url: string }> {
    return (this.server ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handle(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(400);
          res.end();
        });
      });
      // An answer can take an hour.
      server.requestTimeout = 0;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` }));
      server.unref();
    }));
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const ctx = this.launches.get(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!ctx) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const message = await body(req);
    const mcp = cloudToolServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // A caller that goes away stops waiting.
    res.on('close', () => void mcp.close().catch(() => {}));
    await mcp.connect(transport);
    await transport.handleRequest(req, res, message);
  }

  async open(thread: Thread, launch: { bearer: string }): Promise<LaunchTools> {
    const { url } = await this.listen();
    const bearer = randomBytes(24).toString('base64url');
    const chatId = thread.id;
    const codex = thread.agent === 'codex';
    const buildMode = permissionMode({ ...thread, planMode: false }).claude;
    let approved = false;
    let next: string | null = null;
    const ctx: CloudToolsContext = {
      desk: this.deps.desk,
      chatId,
      orchestration: this.deps.orchestration,
      mode: () => (approved ? buildMode : permissionMode(this.deps.thread(chatId) ?? thread).claude),
      buildMode,
      planApproved: () => approved,
      approvedPlan: () => {
        // Codex's sandbox was set when its process started: the turn resumes its session in a second one.
        approved = !codex;
        if (codex) next = IMPLEMENT_PLAN;
        this.deps.leavePlanMode(chatId);
      },
      buildsInThisTurn: !codex,
      show: (shown) => this.deps.show(chatId, shown),
      budget: () => this.shown.get(chatId) ?? this.shown.set(chatId, new Map()).get(chatId)!,
      scripts: () => this.deps.scripts(),
      leaveNote: (script, reason) => this.deps.leaveNote(chatId, script, reason),
    };
    const { automation, orchestration } = this.deps;
    const own = this.deps.runs.isRun(chatId);
    // Kept in an automation's workspace on every turn; it answers that a person's turn is no run.
    if (automation || own) ctx.cannotRun = (reason) => this.deps.runs.cannot(chatId, reason);
    const postsTo = this.deps.runs.postsTo(chatId);
    if (postsTo) ctx.post = (message) => this.deps.runs.post(chatId, message);
    ctx.automationWorkspace = Boolean(automation);
    ctx.sealed = automation?.sealed === true;
    const issues = orchestration ? undefined : this.deps.githubIssues;
    if (issues) ctx.githubIssues = { bridge: issues, bearer: launch.bearer };
    this.launches.set(bearer, ctx);
    const base = orchestration ? ORCHESTRATION_DIRECTIVE : [cloudDirective(thread.agent, Boolean(issues)), await this.deps.briefing({ notes: !automation })].filter(Boolean).join('\n');
    const checkout = Boolean(automation && this.deps.checkout);
    // The host's own follow-up to a run is no run, and is as unwatched.
    const unwatched = this.deps.runs.runOf(chatId);
    const trial = Boolean(unwatched?.trial);
    if (trial) {
      // Nobody is asked anything of a trial run.
      ctx.desk = {
        ask: async () => {
          this.deps.runs.trial(chatId, { asked: true });
          return { kind: 'unavailable', message: TRIAL_NOBODY };
        },
      };
      ctx.trial = (tried, why) => this.deps.runs.trial(chatId, { tried, ...(why ? { why } : {}) });
    }
    const about = unwatched ? runDirective({ checkout, macPath: automation?.macPath ?? null, own, postsTo, trial }) : checkout ? automationWorkspaceDirective : '';
    const directive = about ? `${base}\n${about}` : base;
    const shared = { directive, close: () => void this.launches.delete(bearer) };
    if (codex) {
      const at = 'mcp_servers.sideboard';
      const args = [`${at}.url=${JSON.stringify(url)}`, `${at}.env_http_headers={ "Authorization" = "${BEARER_ENV}" }`, `${at}.default_tools_approval_mode="approve"`, `${at}.startup_timeout_sec=60`, `${at}.tool_timeout_sec=${TOOL_WAIT_MS / 1000}`, `shell_environment_policy.set.${BEARER_ENV}=""`];
      const followUp = () => {
        const prompt = next;
        next = null;
        return prompt;
      };
      return { ...shared, mcpArgs: args.flatMap((a) => ['-c', a]), mcpNames: ['sideboard'], env: { [BEARER_ENV]: `Bearer ${bearer}` }, followUp };
    }
    // The bearer rides the env: the command line is readable by every process of the agent's user.
    const config = { mcpServers: { sideboard: { type: 'http', url, headers: { Authorization: `\${${BEARER_ENV}}` }, timeout: TOOL_WAIT_MS } } };
    return {
      ...shared,
      mcpArgs: ['--mcp-config', JSON.stringify(config)],
      mcpNames: ['sideboard'],
      env: { [BEARER_ENV]: `Bearer ${bearer}` },
      control: (proc, prompt) => withClaudeControl(proc, prompt, (request, signal) => cloudCanUseTool(ctx, request, signal)),
    };
  }

  async stop(): Promise<void> {
    this.launches.clear();
    const running = await this.server?.catch(() => null);
    running?.server.closeAllConnections();
    running?.server.close();
  }
}
