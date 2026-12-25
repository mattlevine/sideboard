import type { RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

/**
 * Title and behavior hints for every Sideboard MCP tool. Apps use them to
 * auto-approve reads and to flag what changes things; without them the spec
 * defaults make every tool destructive and open-world. `openWorldHint` is true
 * when the tool reaches GitHub / Linear / AbleTime or starts an agent
 * that can. `read` means the call changes nothing a person would notice: a
 * cache file (list_board) or a log read cursor (wait_for_job) is fine; a git
 * fetch or a thread write is not. `server-profiles.test.ts` fails when a
 * registered tool has no row.
 */
const remote = { openWorld: true } as const;
const replaces = { destructive: true, idempotent: true } as const;

type Hints = Required<Pick<ToolAnnotations, 'title' | 'readOnlyHint' | 'openWorldHint'>> &
  Pick<ToolAnnotations, 'destructiveHint' | 'idempotentHint'>;

const read = (title: string, opts: { openWorld?: boolean } = {}): Hints => ({
  title,
  readOnlyHint: true,
  openWorldHint: opts.openWorld ?? false,
});

const write = (
  title: string,
  opts: { destructive?: boolean; idempotent?: boolean; openWorld?: boolean } = {},
): Hints => ({
  title,
  readOnlyHint: false,
  destructiveHint: opts.destructive ?? false,
  idempotentHint: opts.idempotent ?? false,
  openWorldHint: opts.openWorld ?? false,
});

export const SIDEBOARD_TOOL_ANNOTATIONS: Readonly<Record<string, Hints>> = {
  // Fleet reads
  list_projects: read('List projects'),
  list_board: read('List board cards', remote),
  list_chats: read('List chats'),
  get_chat: read('Get chat'),
  search_chats: read('Search chats'),
  list_archive: read('List archived workspaces and chats'),
  list_org: read('List orchestrators'),
  list_branches: read('List branches'),
  list_prs: read('List pull requests', remote),
  list_issues: read('List issues', remote),
  get_diff: read('Get diff'),
  // Not read-only: fetches the PR base into the local repo and records check state on the chat.
  get_pr_checks: write('Get PR checks', { idempotent: true, openWorld: true }),
  // Not read-only: records the stack id and layer on the chat.
  get_pr_stack: write('Get PR stack', { idempotent: true, openWorld: true }),
  get_turn_result: read('Get turn result'),
  wait_for_turn: read('Wait for turn'),
  list_models: read('List models'),
  // Workspaces and chats
  add_project: write('Add project', { idempotent: true }),
  remove_project: write('Remove project', replaces),
  create_workspace: write('Create workspace', remote),
  get_cloud_github: read('Check cloud GitHub access'),
  set_up_cloud_github: write('Set up cloud GitHub access', remote),
  start_board_card: write('Start board card', remote),
  fork_workspace: write('Fork into new workspace', remote),
  fork_chat: write('Add chat to workspace', remote),
  fanout: write('Best-of-n workspaces', remote),
  send_to_chat: write('Send to chat', { destructive: true, openWorld: true }),
  stop_chat: write('Stop chat', replaces),
  archive_chat: write('Archive chat', replaces),
  archive_workspace: write('Archive workspace', replaces),
  restore_chat: write('Restore chat', { idempotent: true }),
  restore_workspace: write('Restore workspace', { idempotent: true }),
  run_setup: write('Run workspace setup'),
  request_review: write('Request review', remote),
  adopt_chat: write('Adopt a cloud chat', { openWorld: true }),
  list_cloud_chats: read('List cloud chats and their owners'),
  ask_git: write('Ask agent to commit, push, or open PR', { destructive: true, openWorld: true }),
  set_workspace_tags: write('Set workspace tags', replaces),
  set_wake_on_github_edges: write('Wake on CI and review requests', { idempotent: true }),
  set_caffeinate: write('Keep Mac awake', { idempotent: true }),
  // PR stacks
  open_pr_stack_layers: write('Open PR stack layers', remote),
  add_stack_layer: write('Add PR stack layer', remote),
  create_pr_stack: write('Create PR stack', remote),
  // Orchestrators and plans
  create_orchestrator: write('Create sub-orchestrator'),
  run_as_orchestrator: write('Run as orchestrator', { idempotent: true }),
  hand_off_orchestrator: write('Hand off orchestrator', { destructive: true }),
  note_orchestrator: write('Note to orchestrator'),
  get_orchestrator: read('Get orchestrator'),
  notify_orchestrator: write('Notify orchestrator'),
  list_peers: read('List peer chats'),
  send_to_peer: write('Send to peer chat'),
  list_order: read('Get plan'),
  set_plan: write('Set plan', { idempotent: true }),
  set_dependency: write('Add plan step'),
  clear_dependency: write('Remove plan step', replaces),
  satisfy_dependency: write('Mark plan gate met', { idempotent: true }),
  execute_plan: write('Run plan', remote),
  show_plan: write('Show plan', { idempotent: true }),
  lead_memory: write('Lead memory', { destructive: true }),
  // Panes and questions in Sideboard (or MCP App cards)
  present_artifact: write('Show document', { idempotent: true }),
  present_schema: write('Show table or form', { idempotent: true }),
  present_files: write('Show files', { idempotent: true }),
  present_plan: write('Present plan for approval'),
  ask_user: write('Ask the person'),
  // Run scripts, jobs, computer use
  list_run_scripts: read('List run scripts'),
  run_dev_script: write('Start run script'),
  stop_dev_script: write('Stop run script', replaces),
  get_run_log: read('Read run log'),
  wait_for_job: read('Wait for job'),
  stop_job: write('Stop job', replaces),
  computer_use: write('Use this Mac', { destructive: true, openWorld: true }),
  // Not read-only: under ask it writes the pending approval the Needs you row shows.
  // Schedules and follow-ups
  list_schedules: read('List automations'),
  create_schedule: write('Create automation'),
  update_schedule: write('Update automation', replaces),
  delete_schedule: write('Delete automation', replaces),
  run_schedule: write('Run automation now', remote),
  list_follow_ups: read('List follow-ups'),
  create_follow_up: write('Create follow-up'),
  delete_follow_up: write('Delete follow-up', replaces),
  // Settings-backed context and env
  get_viewer_context: read('Get user context'),
  update_viewer_context: write('Update user context', replaces),
  get_settings: read('Get settings'),
  // Raises a confirmation card; the person's answer applies it.
  set_setting: write('Ask to change settings', replaces),
  get_setup_guide: read('Check a setup guide'),
  list_env: read('List environment variables'),
  list_mcp_servers: read('List registered MCP servers'),
  set_env: write('Set environment variable', replaces),
  delete_env: write('Delete environment variable', replaces),
  // GitHub Issues
  github_search_issues: read('Search GitHub issues', remote),
  github_list_projects: read('List GitHub projects', remote),
  github_get_issue: read('Get GitHub issue', remote),
  github_download_attachment: write('Download GitHub attachment', { idempotent: true, openWorld: true }),
  github_comment: write('Comment on GitHub issue', remote),
  github_update_issue: write('Update GitHub issue', { ...replaces, openWorld: true }),
  github_create_issue: write('Create GitHub issue', remote),
  // Linear
  linear_list_teams: read('List Linear teams', remote),
  linear_list_projects: read('List Linear projects', remote),
  linear_list_initiatives: read('List Linear initiatives', remote),
  linear_search_issues: read('Search Linear issues', remote),
  linear_get_issue: read('Get Linear issue', remote),
  linear_download_attachment: write('Download Linear attachment', { idempotent: true, openWorld: true }),
  linear_create_issue: write('Create Linear issue', remote),
  linear_create_initiative: write('Create Linear initiative', remote),
  linear_create_project: write('Create Linear project', remote),
  linear_create_milestone: write('Create Linear milestone', remote),
  linear_update_issue: write('Update Linear issue', { ...replaces, openWorld: true }),
  linear_comment: write('Comment on Linear issue', remote),
  // AbleTime
  abletime_orientation: read('AbleTime orientation', remote),
  abletime_list_projects: read('List AbleTime projects', remote),
  abletime_list_tasks: read('List AbleTime tasks', remote),
  abletime_search_tasks: read('Search AbleTime tasks', remote),
  abletime_get_task: read('Get AbleTime task', remote),
  abletime_download_attachment: write('Download AbleTime attachment', { idempotent: true, openWorld: true }),
  abletime_comment: write('Comment on AbleTime task', remote),
  abletime_update_task: write('Update AbleTime task', { ...replaces, openWorld: true }),
  abletime_create_task: write('Create AbleTime task', remote),
  abletime_ensure_task: write('Find or create AbleTime task', { idempotent: true, openWorld: true }),
};

/** Stamp title + annotations on every registered tool that has a row (the test requires one for each). */
export function applyToolAnnotations(tools: ReadonlyMap<string, RegisteredTool>): void {
  for (const [name, tool] of tools) {
    const hints = SIDEBOARD_TOOL_ANNOTATIONS[name];
    if (hints) tool.update({ title: hints.title, annotations: hints });
  }
}
