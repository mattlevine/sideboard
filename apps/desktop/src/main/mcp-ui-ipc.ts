import { ipcMain } from 'electron';
import {
  getMcpUiHost,
  isMcpAppCandidateName,
  mcpAppsAgent,
  readThread,
  stashMcpAppModelContext,
  type McpAppAgent,
} from '@sideboard-ai/core';

/** The chat's agent (Claude when unknown) and its project dirs for server lookup. */
function chatFor(threadId: unknown): { agent: McpAppAgent | null; dirs?: string[] } {
  if (typeof threadId !== 'string' || !threadId.trim()) return { agent: 'claude' };
  const thread = readThread(threadId.trim());
  if (!thread) return { agent: 'claude' };
  return {
    agent: mcpAppsAgent(thread.agent),
    dirs: [thread.repoPath, thread.worktreePath].filter((path) => path.trim()),
  };
}

/** MCP Apps host for MCP tools any supported agent called (Claude, Codex, Cursor, OpenCode, ACP). */
export function registerMcpUiIpc(): void {
  const host = getMcpUiHost();

  ipcMain.handle('mcpUi:lookup', async (_e, toolName: unknown, threadId: unknown) => {
    if (typeof toolName !== 'string') return null;
    const chat = chatFor(threadId);
    if (!chat.agent || !isMcpAppCandidateName(chat.agent, toolName)) return null;
    return host.viewForTool(chat.agent, toolName, chat.dirs);
  });

  ipcMain.handle(
    'mcpUi:callTool',
    async (_e, server: unknown, tool: unknown, args: unknown, threadId: unknown) => {
      if (typeof server !== 'string' || typeof tool !== 'string') {
        throw new Error('invalid mcp-ui tool call');
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('invalid mcp-ui tool arguments');
      }
      const chat = chatFor(threadId);
      if (!chat.agent) throw new Error('MCP Apps are not available for this chat');
      return host.callTool(server, tool, args as Record<string, unknown>, chat.dirs, chat.agent);
    },
  );

  ipcMain.handle('mcpUi:readResource', async (_e, server: unknown, uri: unknown, threadId: unknown) => {
    if (typeof server !== 'string' || typeof uri !== 'string' || !uri.trim()) {
      throw new Error('invalid mcp-ui resource read');
    }
    const chat = chatFor(threadId);
    if (!chat.agent) throw new Error('MCP Apps are not available for this chat');
    return host.readResource(server, uri, chat.dirs, chat.agent);
  });

  ipcMain.handle('mcpUi:updateModelContext', async (_e, threadId: unknown, text: unknown) => {
    if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('invalid mcp-ui thread');
    if (typeof text !== 'string' || !text.trim()) throw new Error('invalid mcp-ui context');
    const thread = readThread(threadId.trim());
    if (!thread || !mcpAppsAgent(thread.agent)) throw new Error('MCP Apps are not available for this chat');
    stashMcpAppModelContext(thread.id, text);
  });
}
