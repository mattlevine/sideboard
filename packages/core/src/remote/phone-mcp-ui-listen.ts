import { getMcpUiHost } from '../mcp-ui/host.js';
import { mcpAppsAgent } from '../mcp-ui/app-agents.js';
import { sendCardMessage } from '../mcp-ui/card-message.js';
import { stashMcpAppModelContext } from '../mcp-ui/model-context.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { readPhoneThread, type PhoneControlRequest } from './phone-chats.js';
import { deliverPhoneTurn, emitControl, getPhoneOpenChat, phoneError, type RemoteOutbound } from './phone-live.js';
import {
  phoneMcpProjectDirs,
  phoneMcpToolPayloadFromMessages,
  phoneMcpUiView,
  type PhoneMcpUiRequest,
} from './phone-mcp-ui.js';
import { listPhoneMessages, type PhoneTranscriptMessage } from './phone-transcript.js';

/** App refs in the last `opened` transcript sent for the phone's open chat. */
let openedApps: { chatId: string; key: string } | null = null;

function appsKey(messages: PhoneTranscriptMessage[]): string {
  return messages.map((message) => (message.apps ?? []).map((app) => app.id).join(',')).join('|');
}

/** Record the app refs an `opened` frame carried, so a later lookup can tell whether they changed. */
export function notePhoneOpenedApps(chatId: string, messages: PhoneTranscriptMessage[]): void {
  openedApps = { chatId, key: appsKey(messages) };
}

/**
 * A lookup that listed a server for the first time (cold host after a Mac
 * restart) can change which tools get a card slot. Send the open, idle chat
 * again (`opened` with `refresh`: transcript only, no pending-ask re-send) so
 * the phone asks for the card tools instead of the first four.
 */
function republishIfAppsChanged(chatId: string, republish: (chatId: string) => void): void {
  if (getPhoneOpenChat() !== chatId) return;
  const thread = readPhoneThread(chatId);
  if (!thread || thread.status === 'running' || thread.status === 'queued') return;
  const key = appsKey(listPhoneMessages(thread));
  if (openedApps?.chatId === chatId && openedApps.key === key) return;
  republish(chatId);
}

/** Handle phone MCP App lookup, tool call, and resource read. */
export function dispatchPhoneMcpUi(
  cmd: PhoneControlRequest,
  opts: { onOutbound: (msg: RemoteOutbound) => void },
  republish?: (chatId: string) => void,
): cmd is PhoneMcpUiRequest {
  if (
    cmd.op !== 'mcp-ui' &&
    cmd.op !== 'mcp-ui-call' &&
    cmd.op !== 'mcp-ui-read' &&
    cmd.op !== 'mcp-ui-context' &&
    cmd.op !== 'mcp-ui-message'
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
  const projectDirs = phoneMcpProjectDirs(thread);
  if (cmd.op === 'mcp-ui-context') {
    stashMcpAppModelContext(thread.id, cmd.text);
    emitControl(opts, { op: 'mcp-ui-context', chatId, reqId, result: {} });
    return true;
  }
  if (cmd.op === 'mcp-ui-message') {
    // Not the `prompt` op: that one records the person's own send.
    void sendCardMessage(getOrchestrator(), thread.id, cmd.text)
      .then(() => {
        emitControl(opts, { op: 'mcp-ui-message', chatId, reqId, result: {} });
        deliverPhoneTurn(opts, chatId);
      })
      .catch((err: unknown) => emitControl(opts, { op: 'mcp-ui-message', chatId, reqId, error: phoneError(err) }));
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
  const host = getMcpUiHost();
  const listedBefore = host.hasListedServerFor(agent, cmd.tool, projectDirs);
  void host
    .viewForTool(agent, cmd.tool, projectDirs)
    .then((view) => {
      emitControl(opts, { op: 'mcp-ui', chatId, reqId, view: phoneMcpUiView(view, payload) });
      if (republish && !listedBefore && host.hasListedServerFor(agent, cmd.tool, projectDirs)) {
        republishIfAppsChanged(chatId, republish);
      }
    })
    .catch((err: unknown) => emitControl(opts, { op: 'error', chatId, message: phoneError(err) }));
  return true;
}
