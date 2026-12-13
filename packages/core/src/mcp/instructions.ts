import { MCP_WAIT_FOR_TURN_MAX_MS } from './wait-for-turn.js';

/**
 * `initialize.instructions` for an app that started this server itself (the
 * external profile). Sideboard's own turns get their orientation from the turn
 * prompt instead, so they send none.
 */
export const EXTERNAL_MCP_INSTRUCTIONS = [
  'Sideboard runs coding agents (Claude Code, Codex, Cursor, OpenCode, …) in isolated git worktrees on this Mac and shows them on a board.',
  'A project is a registered git repo: list_projects gives each one\'s path, which is the repoPath for other tools. A workspace is one checkout with one or more chats (agents).',
  `To delegate work: list_projects → create_workspace (repoPath, sourceType, sourceRef) → send_to_chat (the returned id, your prompt) → wait_for_turn. wait_for_turn returns within ${Math.round(MCP_WAIT_FOR_TURN_MAX_MS / 1000)}s; while stillRunning is true, call it again.`,
  'Chat ids come from list_chats, list_board, or create_workspace. get_diff and get_pr_checks show the work; ask_git has the worktree agent commit, push, or open a PR.',
  'Merging, landing, and deleting are the person\'s call: ask them, and they finish it in Sideboard.',
  'Keep Sideboard.app (or `sideboard serve`) running: without it, a turn runs inside this MCP process and stops when this app closes the server.',
].join('\n');
