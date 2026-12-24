import type { AgentKind, ThreadAttachment } from '../types/thread.js';
import { coerceOrchestratorAgent } from '../agents/orchestrator-capable.js';
import { buildCodeRefAttachment } from '../composer/code-ref.js';
import { stageBuffersAsAttachments } from '../composer/stage-files.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { dispatchPhoneMcpUi, notePhoneOpenedApps } from './phone-mcp-ui-listen.js';
import { followUpBehavior, resolveOrchestratorDefaults } from '../store/app-settings.js';
import { resolveCreateFirstPrompt } from '../threads/implied-first-prompt.js';
import { visibleAssistantText } from '../agents/message-parts.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import {
  phoneFilePreview,
  phoneMediaReply,
  phoneWorktreeRelative,
  type PhoneOpenFileRequest,
} from './phone-media.js';
import {
  phoneArtifactDocuments,
  phoneArtifactReply,
  type PhoneOpenArtifactRequest,
} from './phone-artifact.js';
import { readPhoneChangePatch } from './phone-panes.js';
import { dispatchPhoneWorkspace } from './phone-workspace-ops.js';
import { dispatchPhonePermission, phonePermissionView } from './phone-permission.js';
import { dispatchPhoneCloud } from './phone-cloud.js';
import {
  archivePhoneChat,
  createPhoneChat,
  createPhoneOrchestration,
  createPhoneProjectWorktree,
  createPhoneWorktreeAgent,
  listPhoneHistory,
  listPhoneModels,
  listPhoneSidebar,
  openPhoneChat,
  phoneComposerOptions,
  phoneTurnAttachments,
  findPhoneChat,
  readPhoneThread,
  takePhoneControl,
  type PhoneControlRequest,
  type PhoneDraft,
  type PhoneOpened,
} from './phone-chats.js';
import { takePhoneSendId } from './phone-send-ids.js';
import { republishPendingAsk } from './phone-pending-ask.js';
import { listPhoneSources } from './phone-sources.js';
import {
  REMOTE_STOPPED_REPLY,
  bumpChat,
  chatGeneration,
  deliverPhoneTurn,
  emitChatTurn,
  emitControl,
  enqueueChat,
  finishPhoneTurn,
  interruptChat,
  getPhoneOpenChat,
  phoneError,
  phoneTurnGen,
  setPhoneOpenChat,
  watchPhoneStream,
  type RemoteOutbound,
} from './phone-live.js';
import {
  beginCoordinatorPrompt,
  formatRemotePrompt,
  phoneFollowUpQueues,
  waitForPhoneTurn,
} from './phone-turn.js';
import { answerCompletionLimit, fromPerson, recordPersonSend } from '../store/person-send.js';
import { createCloudFromPhone } from './phone-cloud-create.js';

export { REMOTE_STOPPED_REPLY };
export type { RemoteOutbound };
export { formatRemotePrompt, interruptRemoteCoordinator, isRemoteStopCommand } from './phone-turn.js';

function emitOpened(
  opts: { onOutbound: (msg: RemoteOutbound) => void },
  opened: PhoneOpened,
  refresh?: true,
): void {
  setPhoneOpenChat(opened.chat.id);
  notePhoneOpenedApps(opened.chat.id, opened.messages);
  emitControl(opts, { op: 'opened', ...opened, permission: phonePermissionView(opened.chat.id), ...(refresh && { refresh }) });
}

function publishOpenedChat(
  opts: { onOutbound: (msg: RemoteOutbound) => void },
  chatId: string,
): void {
  const opened = openPhoneChat(chatId);
  if (!opened) {
    emitControl(opts, { op: 'error', message: 'That agent is not on this Mac.' });
    return;
  }
  emitOpened(opts, opened);
  if (opened.chat.status === 'running' || opened.chat.status === 'queued') {
    deliverPhoneTurn(opts, opened.chat.id);
    return;
  }
  republishPendingAsk(opts, opened.chat.id);
}

function applyPhoneOptions(chatId: string, draft: PhoneDraft): void {
  const patch: PhoneDraft = {};
  if (draft.agent) patch.agent = draft.agent;
  if (draft.acpHarness !== undefined) patch.acpHarness = draft.acpHarness;
  else if (draft.agent) patch.acpHarness = draft.agent === 'acp' ? 'gemini' : null;
  if ('model' in draft) patch.model = draft.model ?? null;
  if (draft.effort) patch.effort = draft.effort;
  if (draft.fast !== undefined) patch.fast = draft.fast;
  if (draft.planMode !== undefined) patch.planMode = draft.planMode;
  if (draft.autonomy) patch.autonomy = draft.autonomy;
  if (Object.keys(patch).length === 0) return;
  getOrchestrator().setThreadOptions(chatId, patch);
}

function stagePhoneTurnFiles(worktreePath: string, draft: PhoneDraft): ThreadAttachment[] {
  const links = phoneTurnAttachments({ links: draft.links });
  const files = stageBuffersAsAttachments(
    worktreePath,
    (draft.files ?? []).map((file) => ({ name: file.name, dataBase64: file.dataBase64 })),
  );
  const refs = (draft.refs ?? []).map((ref) => buildCodeRefAttachment(ref));
  return [...links, ...files, ...refs];
}

function handlePhoneControl(
  cmd: PhoneControlRequest,
  opts: {
    agent?: AgentKind;
    onOutbound: (msg: RemoteOutbound) => void;
    onLog?: (line: string) => void;
    transcribeWav?: (wavBase64: string) => Promise<string>;
    onOpenWorktreeFile?: (request: PhoneOpenFileRequest) => void;
    onOpenArtifact?: (request: PhoneOpenArtifactRequest) => void;
  },
): void {
  const log = opts.onLog ?? (() => undefined);
  if (cmd.op === 'list') {
    // Back on Chats. A later desktop turn must not stream into the chat they left.
    setPhoneOpenChat(null);
    emitControl(opts, { op: 'sidebar', ...listPhoneSidebar() });
    return;
  }
  if (cmd.op === 'history') {
    const page = listPhoneHistory({ query: cmd.query, after: cmd.after });
    emitControl(opts, {
      op: 'history',
      chats: page.chats,
      total: page.total,
      ...(page.next ? { next: page.next } : {}),
      ...(cmd.query ? { query: cmd.query } : {}),
      ...(cmd.after ? { after: cmd.after } : {}),
    });
    return;
  }
  if (cmd.op === 'sources') {
    const repoPath = cmd.repoPath;
    const query = cmd.query;
    void listPhoneSources(repoPath, query)
      .then((page) =>
        emitControl(opts, {
          op: 'sources',
          repoPath,
          ...(query ? { query } : {}),
          ...page,
        }),
      )
      .catch((err: unknown) => {
        emitControl(opts, { op: 'error', message: phoneError(err) });
      });
    return;
  }
  if (cmd.op === 'models') {
    const agent = cmd.agent;
    void listPhoneModels(agent)
      .then((models) => emitControl(opts, { op: 'models', agent, models }))
      .catch((err: unknown) => {
        emitControl(opts, { op: 'error', message: phoneError(err) });
      });
    return;
  }
  if (cmd.op === 'dictate') {
    const id = cmd.id;
    const transcribe = opts.transcribeWav;
    if (!transcribe) {
      emitControl(opts, { op: 'error', message: 'Speech is not available on this Mac.' });
      return;
    }
    void transcribe(cmd.audioBase64)
      .then((text) => emitControl(opts, { op: 'dictated', id, text: text.trim() }))
      .catch((err: unknown) => {
        emitControl(opts, { op: 'error', message: phoneError(err) });
      });
    return;
  }
  if (cmd.op === 'options') {
    const thread = readPhoneThread(cmd.chatId);
    if (!thread) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That agent is not on this Mac.' });
      return;
    }
    try {
      applyPhoneOptions(thread.id, cmd);
      const fresh = readPhoneThread(thread.id) ?? thread;
      emitControl(opts, { op: 'options', chatId: fresh.id, ...phoneComposerOptions(fresh) });
    } catch (err) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: phoneError(err) });
    }
    return;
  }
  if (cmd.op === 'create') {
    if (cmd.where === 'worktree') {
      void (async () => {
        try {
          const opened = createPhoneWorktreeAgent(cmd.chatId, cmd);
          const prompt =
            cmd.prompt?.trim() ||
            (cmd.files?.length || cmd.links?.length ? 'See the attached files.' : '');
          if (prompt) {
            try {
              await getOrchestrator().send(opened.chat.id, fromPerson(opened.chat.id, formatRemotePrompt(prompt)));
            } catch (err) {
              emitControl(opts, { op: 'error', chatId: opened.chat.id, message: phoneError(err) });
            }
          }
          const fresh = openPhoneChat(opened.chat.id) ?? opened;
          emitOpened(opts, fresh);
          if (prompt) deliverPhoneTurn(opts, fresh.chat.id);
        } catch (err) {
          emitControl(opts, { op: 'error', message: phoneError(err) });
        }
      })();
      return;
    }
    if (cmd.where === 'project' && cmd.host === 'cloud') return void createCloudFromPhone(cmd).then((r) => emitControl(opts, r), (err: unknown) => emitControl(opts, { op: 'error', message: phoneError(err) }));
    if (cmd.where === 'project') {
      void createPhoneProjectWorktree(cmd)
        .then(async (opened) => {
          const prompt =
            resolveCreateFirstPrompt({
              sourceType: cmd.sourceType ?? 'branch',
              prompt: cmd.prompt,
            }) || (cmd.files?.length || cmd.links?.length ? 'See the attached files.' : '');
          if (prompt) {
            try {
              await getOrchestrator().send(opened.chat.id, fromPerson(opened.chat.id, formatRemotePrompt(prompt)));
            } catch (err) {
              emitControl(opts, { op: 'error', chatId: opened.chat.id, message: phoneError(err) });
            }
          }
          const fresh = openPhoneChat(opened.chat.id) ?? opened;
          emitOpened(opts, fresh);
          if (prompt) deliverPhoneTurn(opts, fresh.chat.id);
        })
        .catch((err: unknown) => emitControl(opts, { op: 'error', message: phoneError(err) }));
      return;
    }
    const goal = cmd.goal?.trim() || cmd.prompt?.trim() || '';
    if (goal || cmd.files?.length || cmd.links?.length) {
      void createPhoneOrchestration({ ...cmd, goal })
        .then((opened) => {
          emitOpened(opts, opened);
          deliverPhoneTurn(opts, opened.chat.id);
        })
        .catch((err: unknown) => {
          emitControl(opts, { op: 'error', message: phoneError(err) });
        });
      return;
    }
    try {
      const agent = coerceOrchestratorAgent(
        cmd.agent ?? opts.agent ?? resolveOrchestratorDefaults().agent,
      );
      emitOpened(opts, createPhoneChat(agent));
    } catch (err) {
      emitControl(opts, { op: 'error', message: phoneError(err) });
    }
    return;
  }
  if (cmd.op === 'open') {
    const thread = findPhoneChat(cmd.chatId);
    if (!thread) {
      emitControl(opts, { op: 'error', message: 'That agent is not on this Mac.' });
      return;
    }
    if (thread.status === 'archived') {
      void getOrchestrator()
        .restore(thread.id)
        .then(() => {
          emitControl(opts, { op: 'sidebar', ...listPhoneSidebar() });
          publishOpenedChat(opts, thread.id);
        })
        .catch((err: unknown) => {
          emitControl(opts, { op: 'error', message: phoneError(err) });
        });
      return;
    }
    publishOpenedChat(opts, thread.id);
    return;
  }
  if (cmd.op === 'archive') {
    const thread = readPhoneThread(cmd.chatId);
    if (!thread) {
      emitControl(opts, { op: 'error', message: 'That agent is not on this Mac.' });
      return;
    }
    bumpChat(thread.id);
    interruptChat(thread.id, log);
    if (getPhoneOpenChat() === thread.id) setPhoneOpenChat(null);
    archivePhoneChat(thread.id);
    emitControl(opts, { op: 'sidebar', ...listPhoneSidebar() });
    return;
  }
  if (cmd.op === 'restore') {
    const chatId = cmd.chatId;
    void getOrchestrator()
      .restore(chatId)
      .then(() => {
        emitControl(opts, { op: 'sidebar', ...listPhoneSidebar() });
        emitControl(opts, { op: 'restored', chatId });
      })
      .catch((err: unknown) => emitControl(opts, { op: 'error', chatId, message: phoneError(err) }));
    return;
  }
  if (cmd.op === 'media') {
    const thread = readPhoneThread(cmd.chatId);
    void phoneMediaReply(thread?.worktreePath ?? null, cmd.chatId, cmd.path).then((reply) => emitControl(opts, reply));
    return;
  }
  // Card refs changed for the open chat: transcript only, so a pending ask and the phone's sheets stay put.
  const refreshApps = (chatId: string) => { const opened = openPhoneChat(chatId); if (opened) emitOpened(opts, opened, true); };
  if (dispatchPhoneMcpUi(cmd, opts, refreshApps)) return;
  if (cmd.op === 'open-file') {
    const thread = readPhoneThread(cmd.chatId);
    const relative = thread ? phoneWorktreeRelative(thread.worktreePath, cmd.path) : null;
    if (!thread || !relative) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That file is not in this worktree.' });
      return;
    }
    if (cmd.view === 'diff') {
      void readPhoneChangePatch(thread.id, relative, cmd.scope, cmd.commitSha)
        .then((body) => {
          if (!body) {
            emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That file has no changes to show.' });
            return;
          }
          emitControl(opts, {
            op: 'file',
            chatId: cmd.chatId,
            path: relative,
            content: body.content,
            encoding: 'utf8',
            view: 'diff',
            ...(body.truncated ? { truncated: true } : {}),
          });
        })
        .catch(() => {
          emitControl(opts, {
            op: 'error',
            chatId: cmd.chatId,
            message: 'That file could not be opened on the phone.',
          });
        });
      return;
    }
    void getOrchestrator()
      .statPath(thread.id, relative)
      .then(async (kind) => {
        if (kind === 'missing') {
          emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That file is not in this worktree.' });
          return;
        }
        const preview = await phoneFilePreview(thread.worktreePath, relative, kind === 'dir' ? 'dir' : 'file');
        if (!preview) {
          emitControl(opts, {
            op: 'error',
            chatId: cmd.chatId,
            message: 'That file could not be opened on the phone.',
          });
          return;
        }
        emitControl(opts, {
          op: 'file',
          chatId: cmd.chatId,
          path: relative,
          content: preview.content,
          encoding: preview.encoding,
          ...(preview.binary ? { binary: true } : {}),
          ...(preview.directory ? { directory: true } : {}),
          ...(preview.truncated ? { truncated: true } : {}),
          ...(preview.mime ? { mime: preview.mime } : {}),
          ...(cmd.startLine != null ? { startLine: cmd.startLine } : {}),
          ...(cmd.endLine != null ? { endLine: cmd.endLine } : {}),
        });
      })
      .catch(() => {
        emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That file is not in this worktree.' });
      });
    return;
  }
  if (cmd.op === 'open-artifact') {
    const thread = readPhoneThread(cmd.chatId);
    if (!thread) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That agent is not on this Mac.' });
      return;
    }
    const liveParts = readTurnLiveParts(thread.id);
    const docs = phoneArtifactDocuments([
      ...(thread.messages ?? [])
        .filter((message) => message.role === 'agent')
        .map((message) => ({ text: message.text.trim(), parts: message.parts })),
      { text: visibleAssistantText(undefined, liveParts), parts: liveParts },
    ]);
    const body = phoneArtifactReply(docs, { title: cmd.title, ...(cmd.hint ? { hint: cmd.hint } : {}) });
    if (!body) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That artifact is not in this chat.' });
      return;
    }
    emitControl(opts, {
      op: 'artifact',
      chatId: cmd.chatId,
      title: body.title,
      kind: body.kind,
      content: body.content,
      ...(body.truncated ? { truncated: true } : {}),
    });
    return;
  }
  if (cmd.op === 'pane' || cmd.op === 'header' || cmd.op === 'git' || cmd.op === 'review' || cmd.op === 'proof' || cmd.op === 'done-when') {
    dispatchPhoneWorkspace(
      cmd,
      (reply) => emitControl(opts, reply),
      (chatId) => publishOpenedChat(opts, chatId),
    );
    return;
  }
  if (cmd.op === 'stop') {
    if (!readPhoneThread(cmd.chatId)) {
      emitControl(opts, { op: 'error', chatId: cmd.chatId, message: 'That agent is not on this Mac.' });
      return;
    }
    bumpChat(cmd.chatId);
    interruptChat(cmd.chatId, log);
    emitControl(opts, { op: 'stopped', chatId: cmd.chatId });
    return;
  }

  const chatId = cmd.chatId;
  const existing = readPhoneThread(chatId);
  if (existing && cmd.sendId) emitControl(opts, { op: 'received', chatId, sendId: cmd.sendId });
  if (existing && cmd.sendId && !takePhoneSendId(chatId, cmd.sendId)) return; // a retry after a lost ack: acked, not run twice
  if (existing) answerCompletionLimit(chatId); // their turn is taken, even if it waits in the queue
  // Queue keeps the in-flight waiter. This prompt starts after that reply.
  if (phoneFollowUpQueues(existing?.status)) {
    deliverPhoneTurn(opts, chatId);
    const generation = chatGeneration.get(chatId) ?? bumpChat(chatId);
    enqueueChat(chatId, () => runPhonePrompt(opts, cmd, chatId, generation));
    return;
  }
  const generation = bumpChat(chatId);
  phoneTurnGen.set(chatId, generation);
  // Steer has to run now: the per-chat queue is blocked in waitForTurn.
  const task = runPhonePrompt(opts, cmd, chatId, generation);
  enqueueChat(chatId, () => task);
}

function runPhonePrompt(
  opts: {
    onOutbound: (msg: RemoteOutbound) => void;
  },
  cmd: PhoneDraft & { chatId: string; text: string },
  chatId: string,
  generation: number,
): Promise<void> {
  const current = () => chatGeneration.get(chatId) === generation;
  return (async () => {
    if (!current()) return;
    const thread = readPhoneThread(chatId);
    if (!thread) {
      emitControl(opts, { op: 'error', chatId, message: 'That agent is not on this Mac.' });
      return;
    }
    const stopStream = watchPhoneStream(opts, chatId, thread.id, generation);
    try {
      try {
        applyPhoneOptions(thread.id, cmd);
      } catch (err) {
        emitControl(opts, { op: 'error', chatId, message: phoneError(err) });
      }
      if (!current()) return;
      const live = readPhoneThread(thread.id) ?? thread;
      const followUp = followUpBehavior();
      const staged = stagePhoneTurnFiles(live.worktreePath, cmd);
      const text = cmd.text.trim() || (staged.length ? 'See the attached files.' : '');
      recordPersonSend(live, text, 'phone');
      await getOrchestrator().send(thread.id, formatRemotePrompt(text), {
        attachments: staged,
        followUp,
      });
      if (!current()) return;
      await waitForPhoneTurn(thread.id, current);
    } catch (err) {
      if (!current()) return;
      const message = err instanceof Error ? err.message : String(err);
      emitControl(opts, { op: 'error', chatId, message: `Sideboard failed: ${message}` });
      return;
    } finally {
      stopStream();
      finishPhoneTurn(chatId, generation);
    }
    if (!current()) return;
    emitChatTurn(opts, chatId, thread.id);
  })();
}

export function handleRemoteInbound(
  text: string,
  opts: {
    deviceId: string;
    agent?: AgentKind;
    onOutbound: (msg: RemoteOutbound) => void;
    onLog?: (line: string) => void;
    transcribeWav?: (wavBase64: string) => Promise<string>;
    onOpenWorktreeFile?: (request: PhoneOpenFileRequest) => void;
    onOpenArtifact?: (request: PhoneOpenArtifactRequest) => void;
  },
): void {
  const body = text.trim();
  if (dispatchPhonePermission(body, (reply) => emitControl(opts, reply))) return;
  if (dispatchPhoneCloud(body, (reply) => emitControl(opts, reply))) return;
  const control = takePhoneControl(body);
  if (control) {
    if (control === 'invalid') {
      emitControl(opts, { op: 'error', message: 'invalid phone command' });
      return;
    }
    handlePhoneControl(control, opts);
    return;
  }
  beginCoordinatorPrompt(body, opts);
}
