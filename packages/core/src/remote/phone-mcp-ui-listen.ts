import { getMcpUiHost } from '../mcp-ui/host.js';
import { mcpAppsAgent } from '../mcp-ui/app-agents.js';
import { stashMcpAppModelContext } from '../mcp-ui/model-context.js';
import { readPhoneThread, type PhoneControlRequest } from './phone-chats.js';
import { emitControl, phoneError, type RemoteOutbound } from './phone-live.js';
import { phoneMcpToolPayloadFromMessages, type PhoneMcpUiRequest } from './phone-mcp-ui.js';

const PHONE_HTML_CAP = 700_000;

/** Handle phone MCP App lookup, tool call, and resource read. */
export function dispatchPhoneMcpUi(
  cmd: PhoneControlRequest,
  opts: { onOutbound: (msg: RemoteOutbound) => void },
): cmd is PhoneMcpUiRequest {
  if (
    cmd.op !== 'mcp-ui' &&
    cmd.op !== 'mcp-ui-call' &&
    cmd.op !== 'mcp-ui-read' &&
    cmd.op !== 'mcp-ui-context'
  ) {
    return false;
  }
  const thread = readPhoneThread(cmd.chatId);
  const reqId = cmd.reqId;
  const chatId = cmd.chatId;
  const agent = mcpAppsAgent(thread?.agent);
  if (!thread || !agent) {
    if (cmd.op === 'mcp-ui') emitControl(opts, { op: 'mcp-ui', chatId, reqId, view: null });
    else emitControl(opts, { op: cmd.op, chatId, reqId, error: 'MCP Apps are not available for this chat.' });
    return true;
  }
  const projectDirs = [thread.repoPath, thread.worktreePath];
  if (cmd.op === 'mcp-ui-context') {
    stashMcpAppModelContext(thread.id, cmd.text);
    emitControl(opts, { op: 'mcp-ui-context', chatId, reqId, result: {} });
    return true;
  }
  if (cmd.op === 'mcp-ui-call') {
    void getMcpUiHost()
      .callTool(cmd.server, cmd.tool, cmd.args, projectDirs, agent)
      .then((result) => emitControl(opts, { op: 'mcp-ui-call', chatId, reqId, result }))
      .catch((err: unknown) =>
        emitControl(opts, { op: 'mcp-ui-call', chatId, reqId, error: phoneError(err) }),
      );
    return true;
  }
  if (cmd.op === 'mcp-ui-read') {
    void getMcpUiHost()
      .readResource(cmd.server, cmd.uri, projectDirs, agent)
      .then((result) => emitControl(opts, { op: 'mcp-ui-read', chatId, reqId, result }))
      .catch((err: unknown) =>
        emitControl(opts, { op: 'mcp-ui-read', chatId, reqId, error: phoneError(err) }),
      );
    return true;
  }
  const payload = phoneMcpToolPayloadFromMessages(thread.messages, cmd.tool, cmd.callId);
  void getMcpUiHost()
    .viewForTool(agent, cmd.tool, projectDirs)
    .then((view) => {
      if (!view || view.html.length > PHONE_HTML_CAP) {
        emitControl(opts, { op: 'mcp-ui', chatId, reqId, view: null });
        return;
      }
      emitControl(opts, {
        op: 'mcp-ui',
        chatId,
        reqId,
        view: {
          server: view.server,
          tool: view.tool,
          html: view.html,
          csp: view.csp,
          uri: view.uri,
          input: payload?.input ?? {},
          resultText: payload?.resultText ?? '',
          isError: payload?.isError ?? false,
        },
      });
    })
    .catch((err: unknown) => emitControl(opts, { op: 'error', chatId, message: phoneError(err) }));
  return true;
}
