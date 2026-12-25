import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AgentRpcClient } from '../agent-rpc/client.js';
import { githubUnavailable, type GithubSetup } from '../cloud/cloud-github-setup.js';
import { mcpJson } from './issue-list.js';

/**
 * The GitHub App steps of cloud setup, for the orchestrator
 * (docs/system/self-hosted-cloud.md §16 S4). Like `create_workspace host:
 * "cloud"`, the tool is the face of a desktop agent-RPC method: the desktop
 * holds the cloud client and opens the person's browser.
 */
async function call(method: 'cloud.githubStatus' | 'cloud.githubSetUp', params: Record<string, unknown>) {
  let client: AgentRpcClient;
  try {
    client = new AgentRpcClient();
  } catch {
    return mcpJson(githubUnavailable('Sideboard desktop is not running; it holds the connection to your cloud host.'), true);
  }
  try {
    const result = (await client.call(method, params)) as GithubSetup;
    return mcpJson(result, !result.ok);
  } finally {
    client.close?.();
  }
}

const repo = z.string().optional().describe('"owner/name"; default: the cloud workspaces’ repos');

export function registerCloudGithubTools(server: McpServer): void {
  server.tool(
    'get_cloud_github',
    'Whether cloud agents can reach GitHub repos: per repo, ready, needs-app, needs-install, waiting-for-app or unknown, and what to do next. Opens nothing.',
    { repo },
    async (args) => call('cloud.githubStatus', args),
  );
  server.tool(
    'set_up_cloud_github',
    'Take the next GitHub App step for the cloud: opens GitHub in the person’s browser to create the App for a repo’s owner, or to install it. The person approves there; no key or token comes back. Returns at once, so follow with get_cloud_github. Safe to repeat.',
    { repo, reopen: z.boolean().optional().describe('Open the page again, if the person closed it') },
    async (args) => call('cloud.githubSetUp', args),
  );
}
