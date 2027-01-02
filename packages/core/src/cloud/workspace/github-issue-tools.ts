/**
 * Sideboard's GitHub issue tools as a cloud agent has them
 * (docs/system/self-hosted-cloud.md "GitHub issue tools"), under the Mac's
 * names and arguments (mcp/github-tool-specs.ts). Each call is forwarded to the
 * cloud host, which holds the GitHub App and judges it; nothing here has a
 * token, and the launch's own bearer stays with this process (uid
 * `sideboard`), never the agent's.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { extensionForContentType, type DownloadedIssueAttachment } from '../../integrations/issue-attachments.js';
import { mcpJson } from '../../mcp/issue-list.js';
import { GITHUB_ISSUE_MCP_TOOL_NAMES, GITHUB_ISSUE_TOOL_SPECS, type GithubIssueToolName } from '../../mcp/github-tool-specs.js';
import { ATTACHMENTS_DIR, attachmentsGitignoreBody } from '../../paths/workspace-scratch.js';
import type { AgentSpawner } from './agent-spawner.js';
import { ATTACHMENT_WRITER } from './attachment-writer.js';
import { pinnedRequest, type HostTarget, type PinnedResponse } from './host-link.js';
import { ATTACHMENT_NAME_HEADER, ATTACHMENT_TYPE_HEADER, MACHINE_HEADER, ROUTES, type GithubIssueReply, type GithubIssueRequest } from './wire.js';

/** Where a launch's calls go, and where what it downloads is put. */
export type GithubIssueBridge = {
  send(bearer: string, request: GithubIssueRequest, signal: AbortSignal): Promise<PinnedResponse>;
  save(name: string, contentType: string | undefined, bytes: Buffer): Promise<DownloadedIssueAttachment>;
};

export function githubIssueBridge(opts: { target: HostTarget; machineToken: string; spawner: AgentSpawner; checkoutDir: string; path: string }): GithubIssueBridge {
  return {
    send: (bearer, request, signal) =>
      pinnedRequest(opts.target, {
        method: 'POST',
        path: ROUTES.githubIssues,
        headers: { [MACHINE_HEADER]: opts.machineToken, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        timeoutMs: 90_000,
        signal,
      }),
    async save(name, contentType, bytes) {
      const proc = opts.spawner.spawn({
        argv: [process.execPath, '-e', ATTACHMENT_WRITER, opts.checkoutDir, ATTACHMENTS_DIR, extensionForContentType(contentType, name), attachmentsGitignoreBody()],
        env: { PATH: opts.path },
        cwd: opts.checkoutDir,
        stdin: bytes.toString('base64'),
      });
      const chunks: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
      proc.stderr.resume();
      const ended = new Promise<void>((r) => void proc.stdout.once('end', r).once('close', r));
      const code = await proc.exit;
      await ended;
      if (code !== 0) throw new Error(`the attachment could not be written to ${ATTACHMENTS_DIR}/`);
      const saved = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { name: string }).name;
      return { name: saved, path: `${ATTACHMENTS_DIR}/${saved}`, bytes: bytes.length, ...(contentType ? { contentType } : {}) };
    },
  };
}

const WRITES: ReadonlySet<string> = new Set<GithubIssueToolName>(['github_comment', 'github_update_issue', 'github_create_issue']);

export const PLAN_MODE_BLOCKS = 'Plan mode is on, so this action stays blocked.';

/** What is different from the Mac, said in the description the model reads. */
const HERE: Partial<Record<GithubIssueToolName, string>> = {
  github_search_issues: ' Here: this workspace’s repository only.',
  github_list_projects: ' Mac-only: refuses here.',
  github_get_issue: ' Here: projects are not read.',
  github_update_issue: ' Here: project, parent and relations are Mac-only.',
};

const repoPathHere = z.string().optional().describe('Ignored here: this workspace has one repository.');

/** An issue tool of this turn's launch; `mode` is the chat's permission mode now. */
export type GithubIssueCalls = { bridge: GithubIssueBridge; bearer: string };

export function registerCloudGithubIssueTools(server: McpServer, issues: GithubIssueCalls, mode: () => string): void {
  const call = async (tool: GithubIssueToolName, args: Record<string, unknown>, signal: AbortSignal) => {
    const fail = (error: string) => mcpJson({ error }, true);
    if (WRITES.has(tool) && mode() === 'plan') return fail(PLAN_MODE_BLOCKS);
    const { repoPath: _here, ...sent } = args;
    let reply: PinnedResponse;
    try {
      reply = await issues.bridge.send(issues.bearer, { tool, args: sent }, signal);
    } catch (err) {
      return fail(`the cloud host could not be reached: ${(err as Error).message}${WRITES.has(tool) ? '. The change may have gone through: check before sending it again.' : ''}`);
    }
    const name = reply.headers[ATTACHMENT_NAME_HEADER];
    try {
      if (reply.status === 200 && typeof name === 'string') {
        const type = String(reply.headers[ATTACHMENT_TYPE_HEADER] ?? '') || undefined;
        const wanted = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : decodeURIComponent(name);
        return mcpJson(await issues.bridge.save(wanted, type, reply.body));
      }
      const parsed = JSON.parse(reply.body.toString('utf8') || '{}') as GithubIssueReply;
      if (reply.status === 200 && parsed.error === undefined) return mcpJson(parsed.result);
      return fail(parsed.error ?? `the cloud host refused this (${reply.status})`);
    } catch (err) {
      return fail((err as Error).message);
    }
  };
  for (const tool of GITHUB_ISSUE_MCP_TOOL_NAMES) {
    const spec = GITHUB_ISSUE_TOOL_SPECS[tool];
    server.registerTool(
      tool,
      { description: `${spec.description}${HERE[tool] ?? ''}`, inputSchema: { ...(spec.inputSchema as z.ZodRawShape), repoPath: repoPathHere } },
      (args: Record<string, unknown>, extra: { signal: AbortSignal }) => call(tool, args, extra.signal),
    );
  }
}
