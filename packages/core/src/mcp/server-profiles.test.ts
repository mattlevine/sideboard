import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME } from './cards/index.js';
import {
  EXTERNAL_CARD_MCP_TOOLS,
  EXTERNAL_MCP_TOOLS,
  EXTERNAL_ORCHESTRATOR_MCP_TOOLS,
  WORKTREE_ABLETIME_MCP_TOOLS,
  WORKTREE_LINEAR_MCP_TOOLS,
} from './profile.js';
import { EXTERNAL_MCP_INSTRUCTIONS } from './instructions.js';
import { SIDEBOARD_TOOL_ANNOTATIONS } from './tool-annotations.js';
import { EXTERNAL_ASK_GIT_DESCRIPTION } from './external-profile.js';

/**
 * The tool names Sideboard's own turns got before the external profile
 * (an orchestration chat and a worktree chat, no Account connections). The
 * external profile must not change them.
 */
const ORCHESTRATION_TOOLS = [
  'add_project', 'add_stack_layer', 'archive_chat', 'archive_workspace', 'ask_git', 'ask_user',
  'clear_dependency', 'computer_use', 'create_follow_up', 'create_orchestrator', 'create_pr_stack',
  'create_schedule', 'create_workspace', 'delete_env', 'delete_follow_up', 'delete_schedule',
  'execute_plan', 'fanout', 'fork_chat', 'fork_workspace', 'get_chat', 'get_diff', 'get_pr_checks',
  'get_pr_stack', 'get_run_log', 'get_turn_result', 'get_viewer_context', 'github_comment',
  'github_create_issue', 'github_download_attachment', 'github_get_issue', 'github_list_projects',
  'github_search_issues', 'github_update_issue', 'list_archive', 'list_board', 'list_branches',
  'list_chats', 'list_env', 'list_follow_ups', 'list_issues', 'list_mcp_servers', 'list_models', 'list_order', 'list_org',
  'list_projects', 'list_prs', 'list_run_scripts', 'list_schedules', 'note_orchestrator',
  'open_pr_stack_layers', 'present_artifact', 'present_files', 'present_plan', 'present_schema',
  'remove_project', 'request_review', 'restore_chat', 'restore_workspace', 'run_dev_script',
  'run_schedule', 'run_setup', 'satisfy_dependency', 'search_chats', 'send_to_chat', 'set_caffeinate',
  'set_dependency', 'set_env', 'set_plan', 'set_wake_on_github_edges', 'set_workspace_tags',
  'show_plan', 'start_board_card', 'stop_chat', 'stop_dev_script', 'stop_job', 'update_schedule',
  'update_viewer_context', 'wait_for_job', 'wait_for_turn',
];

const WORKTREE_TOOLS = [
  'ask_user', 'clear_dependency', 'computer_use', 'create_follow_up', 'create_schedule', 'delete_env',
  'delete_follow_up', 'delete_schedule', 'get_orchestrator', 'get_run_log', 'get_viewer_context',
  'github_comment', 'github_create_issue', 'github_download_attachment', 'github_get_issue',
  'github_list_projects', 'github_search_issues', 'github_update_issue', 'list_env', 'list_follow_ups',
  'list_order', 'list_peers', 'list_run_scripts', 'list_schedules', 'merge_gate', 'notify_orchestrator',
  'present_artifact', 'present_files', 'present_plan', 'present_schema', 'run_dev_script', 'run_schedule',
  'satisfy_dependency', 'send_to_peer', 'set_dependency', 'set_env', 'set_wake_on_github_edges',
  'set_workspace_tags', 'show_plan', 'stop_dev_script', 'stop_job', 'update_schedule',
  'update_viewer_context', 'wait_for_job',
];

const ORCH_ENV = {
  SIDEBOARD_MCP_PROFILE: 'orchestration',
  SIDEBOARD_ORCHESTRATOR_THREAD_ID: 'orch-1',
  SIDEBOARD_THREAD_ID: 'orch-1',
};
const WORKTREE_ENV = { SIDEBOARD_MCP_PROFILE: 'worktree', SIDEBOARD_THREAD_ID: 'wt-1' };

async function connect(env: Record<string, string>, opts: { cards?: boolean } = {}) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const { createSideboardMcpServer } = await import('./server.js');
  const server = await createSideboardMcpServer();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client(
    { name: 'outside-app', version: '0' },
    opts.cards ? { capabilities: { experimental: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME] } } } } : {},
  );
  await client.connect(clientSide);
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((t) => t.name).sort();
}

function callText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n');
}

afterEach(() => vi.unstubAllEnvs());

describe('Sideboard MCP profiles', () => {
  it('gives Sideboard orchestration and worktree turns exactly the tools they had', async () => {
    const orch = await connect(ORCH_ENV);
    expect(await toolNames(orch)).toEqual(ORCHESTRATION_TOOLS);
    await orch.close();
    const wt = await connect(WORKTREE_ENV);
    expect(await toolNames(wt)).toEqual(WORKTREE_TOOLS);
    await wt.close();
  }, 60_000);

  it('sends no instructions to Sideboard turns (their turn prompt orients them)', async () => {
    const orch = await connect(ORCH_ENV);
    expect(orch.getInstructions()).toBeUndefined();
    await orch.close();
  }, 60_000);

  it('opts an outside app back into everything with SIDEBOARD_MCP_PROFILE=full', async () => {
    const client = await connect({ SIDEBOARD_MCP_PROFILE: 'full' });
    expect(await toolNames(client)).toEqual(
      [...ORCHESTRATION_TOOLS, 'hand_off_orchestrator', 'run_as_orchestrator'].sort(),
    );
    await client.close();
  }, 60_000);

  it('gives an outside app the external tools, instructions, and the real version', async () => {
    const client = await connect({});
    expect(await toolNames(client)).toEqual([...EXTERNAL_MCP_TOOLS].sort());
    expect(client.getInstructions()).toBe(EXTERNAL_MCP_INSTRUCTIONS);
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(client.getServerVersion()).toEqual({ name: 'sideboard', version: pkg.version });
    const { tools } = await client.listTools();
    // The context every outside turn pays for: was ~80 KB for 81 tools.
    expect(JSON.stringify(tools).length).toBeLessThan(40_000);
    const askGit = tools.find((t) => t.name === 'ask_git');
    expect(askGit?.description).toBe(EXTERNAL_ASK_GIT_DESCRIPTION);
    const actions = (askGit?.inputSchema.properties?.action as { enum?: string[] }).enum;
    expect(actions).toEqual(['commit-push', 'create-draft', 'create-web', 'resolve-conflicts', 'ready-for-review']);
    const merge = await client.callTool({ name: 'ask_git', arguments: { ref: 'any', action: 'merge' } });
    expect(merge.isError).toBe(true);
    await client.close();
  }, 60_000);

  it('lists the card tools only for an app that renders MCP Apps', async () => {
    const client = await connect({}, { cards: true });
    const names = await toolNames(client);
    for (const name of EXTERNAL_CARD_MCP_TOOLS) expect(names).toContain(name);
    expect(names).toHaveLength(EXTERNAL_MCP_TOOLS.length + EXTERNAL_CARD_MCP_TOOLS.length);
    await client.close();
  }, 60_000);

  it('lists the plan tools once the outside chat runs an orchestrator', async () => {
    const client = await connect({});
    expect(await toolNames(client)).not.toContain('set_plan');
    const claimed = await client.callTool({ name: 'run_as_orchestrator', arguments: { goal: 'Ship the relay', title: 'Relay' } });
    expect(claimed.isError).toBeFalsy();
    const names = await toolNames(client);
    for (const name of EXTERNAL_ORCHESTRATOR_MCP_TOOLS) expect(names).toContain(name);
    await client.close();
  }, 60_000);

  it('gives every tool in every profile a title and annotations', async () => {
    for (const [env, cards] of [[ORCH_ENV, false], [WORKTREE_ENV, false], [{}, true]] as const) {
      const client = await connect(env, { cards });
      for (const tool of (await client.listTools()).tools) {
        expect(tool.title, tool.name).toBeTruthy();
        expect(tool.annotations?.title, tool.name).toBe(tool.title);
        expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
        expect(typeof tool.annotations?.openWorldHint, tool.name).toBe('boolean');
        if (!tool.annotations?.readOnlyHint) {
          expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean');
        }
      }
      await client.close();
    }
  }, 60_000);

  it('keeps ask_git, with merge, unchanged for Sideboard turns', async () => {
    const orch = await connect(ORCH_ENV);
    const askGit = (await orch.listTools()).tools.find((t) => t.name === 'ask_git');
    expect(askGit?.description).toMatch(/^Commit & push, open a draft PR, mark ready for review, resolve conflicts, or merge — /);
    expect((askGit?.inputSchema.properties?.action as { enum?: string[] }).enum).toContain('merge');
    await orch.close();
  }, 60_000);

  it('does not mark a tool read-only when it fetches or writes', () => {
    // get_pr_checks git-fetches the PR base and records checks on the chat; get_pr_stack
    // records the stack on the chat; merge_gate writes a pending approval.
    for (const name of ['get_pr_checks', 'get_pr_stack', 'merge_gate']) {
      expect(SIDEBOARD_TOOL_ANNOTATIONS[name]?.readOnlyHint, name).toBe(false);
    }
  });

  it('has annotations for the tools that only register with a connected account', () => {
    for (const name of [...WORKTREE_LINEAR_MCP_TOOLS, ...WORKTREE_ABLETIME_MCP_TOOLS, 'posthog_api', 'lead_memory']) {
      expect(SIDEBOARD_TOOL_ANNOTATIONS[name], name).toBeDefined();
    }
  });
});

describe('repoPath checks', () => {
  it('refuses a missing, non-git, or unregistered repoPath instead of using the cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sb-repo-path-'));
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const file = join(root, 'notes.txt');
    writeFileSync(file, 'not a repo\n');
    const repo = join(root, 'repo');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });

    const client = await connect({});
    const missing = await client.callTool({ name: 'list_branches', arguments: { repoPath: join(root, 'typo') } });
    expect(missing.isError).toBe(true);
    expect(callText(missing)).toMatch(/^No folder at .*typo\. Call list_projects/);

    const aFile = await client.callTool({ name: 'add_project', arguments: { repoPath: file } });
    expect(aFile.isError).toBe(true);
    expect(callText(aFile)).toMatch(/^No folder at .*notes\.txt\./);

    const notGit = await client.callTool({ name: 'add_project', arguments: { repoPath: plain } });
    expect(notGit.isError).toBe(true);
    expect(callText(notGit)).toContain('is not a git repo');
    expect(callText(await client.callTool({ name: 'list_projects', arguments: {} }))).toBe('(no projects)');

    const unregistered = await client.callTool({ name: 'list_prs', arguments: { repoPath: repo } });
    expect(unregistered.isError).toBe(true);
    expect(callText(unregistered)).toContain('is not a Sideboard project. Call list_projects');

    const createUnregistered = await client.callTool({
      name: 'create_workspace',
      arguments: { repoPath: repo, sourceType: 'branch', sourceRef: 'main' },
    });
    expect(createUnregistered.isError).toBe(true);
    expect(callText(createUnregistered)).toContain('is not a Sideboard project. Call list_projects');

    // A trailing space registers the repo itself, not the server's cwd.
    const added = await client.callTool({ name: 'add_project', arguments: { repoPath: `${repo} ` } });
    expect(added.isError).toBeFalsy();
    const projects = callText(await client.callTool({ name: 'list_projects', arguments: {} }));
    expect(projects.split('\n')).toHaveLength(1);
    expect(projects).toContain(`${realpathSync(repo)}`);
    const branches = await client.callTool({ name: 'list_branches', arguments: { repoPath: repo, unmergedOnly: false } });
    expect(branches.isError).toBeFalsy();
    expect(callText(branches)).toContain('main');
    await client.close();
  }, 60_000);
});
