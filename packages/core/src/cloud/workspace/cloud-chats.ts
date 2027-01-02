import { join } from 'node:path';
import { CHAT_RECORD_VERSION, exportChatRecord, installChatRecord, type RecordMessage } from '../../mirror/chat-record.js';
import type { HandoffChat } from '../handoff-wire.js';
import { applyAgentEvent, partsToAssistantText } from '../../agents/message-parts.js';
import { Orchestrator } from '../../orchestrator/orchestrator.js';
import { PROCESS_DIED_NOTE, writeCrashStop } from '../../orchestrator/stop-reason.js';
import { withAppDataDir } from '../../store/paths.js';
import { appendMessage, createEmptyThread, listThreads, readThread, updateThread, writeThread } from '../../store/thread-store.js';
import type { AgentEvent, MessagePart, OrchestratorEvent, Thread, ThreadMessage } from '../../types/thread.js';
import { envPlacer } from '../env-files/place.js';
import type { AskDesk } from './ask-desk.js';
import { spawnCloudTurn, type CloudSpawnDeps } from './cloud-spawn.js';
import type { ChatSettings, SendExtras } from './prompt-run.js';
import type { Chat } from './workspace-store.js';
import { cloudAutonomy } from './harness-launch.js';
import { CLOUD_HARNESSES, isCloudHarnessId } from '../harnesses.js';
import { ReplyLog } from './reply-log.js';
import { transcriptPage, type TranscriptPage } from './transcript-page.js';
import { CloudTurnTools, type TurnToolsDeps } from './turn-tools.js';
import { githubIssueBridge } from './github-issue-tools.js';
import type { HostTarget } from './host-link.js';
import { hasNoCheckout } from './wire.js';
import type { CloudShown } from './show-tools.js';

/**
 * A cloud workspace's chats on core's thread runner
 * (docs/system/self-hosted-cloud.md §26.1): the same thread record, queue,
 * stop, retries, session resume and message parts as a chat on the Mac. The
 * records live under the host's own folder (0700 `sideboard`), which the
 * agent cannot read or write. The workspace host keeps ownership, receipts,
 * turn ids and the journal.
 */

export type CloudChatsOptions = {
  /** A turn presented something, or wrote to its orchestrator: journaled for the person's devices. */
  show(chatId: string, shown: CloudShown): void;
  /** The host's store folder; the thread records go in `app/` under it. */
  dir: string;
  spawn: CloudSpawnDeps;
  /** F2: the asks a turn may raise (ask-desk.ts). */
  desk: AskDesk;
  /** A prompt automation's run, for the turn's tools (prompt-run.ts). */
  runs: TurnToolsDeps['runs'];
  /** C5: the run scripts by side and notes for the Mac (workspace-host.ts). */
  repo: Pick<TurnToolsDeps, 'scripts' | 'briefing' | 'leaveNote'>;
  /** Where this workspace's GitHub issue tool calls go (github-issue-tools.ts). */
  issueHost: { target: HostTarget; machineToken: string };
  onTurnStarted(chatId: string, prompt: string): void;
  onTurnFinished(chatId: string, exitCode: number | null, stopped: boolean): void;
};

/** The adapter, and for ACP which of its two harnesses, a chat of this workspace runs. A test's `command` runs as Claude. */
function chatAgent(harness: string): Pick<Thread, 'agent' | 'acpHarness'> {
  const h = isCloudHarnessId(harness) ? CLOUD_HARNESSES[harness] : CLOUD_HARNESSES.claude;
  return { agent: h.agent, ...(h.acpHarness ? { acpHarness: h.acpHarness } : {}) };
}

/** Whether an output event is part of the reply, and not about the turn. */
const inReply = ({ type }: AgentEvent) => type !== 'session_id' && type !== 'usage' && type !== 'stderr';

/** The stop a return makes before it reads the work (workspace-host.ts). */
export const MOVED_NOTE = 'Moved back to your Mac';

export class CloudChats {
  private readonly appData: string;
  private readonly orchestrator: Orchestrator;
  /** The running turns' parts so far, by chat. */
  private readonly live = new Map<string, MessagePart[]>();
  /** The same on the volume, for a machine that stops mid-turn. */
  private readonly replies: ReplyLog;
  private readonly tools: CloudTurnTools;

  constructor(private readonly opts: CloudChatsOptions) {
    this.appData = join(opts.dir, 'app');
    this.replies = new ReplyLog(join(this.appData, 'replies'));
    // Set on the object, not a copy: its `harness` is read at each launch.
    opts.spawn.placeEnvFiles ??= envPlacer({ spawner: opts.spawn.spawner, checkoutDir: opts.spawn.checkoutDir, storeDir: opts.dir, path: opts.spawn.baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin' });
    this.tools = new CloudTurnTools({
      desk: opts.desk,
      orchestration: opts.spawn.boot.kind === 'orchestration',
      automation: opts.spawn.boot.promptAutomation,
      checkout: Boolean(opts.spawn.boot.repo),
      runs: opts.runs,
      // A kind with no checkout (an orchestration chat, an automation with no project) has no repository.
      githubIssues: hasNoCheckout(opts.spawn.boot.kind)
        ? undefined
        : githubIssueBridge({ ...opts.issueHost, spawner: opts.spawn.spawner, checkoutDir: opts.spawn.checkoutDir, path: opts.spawn.baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin' }),
      thread: (chatId) => this.scope(() => readThread(chatId)),
      leavePlanMode: (chatId) => this.setPlanMode(chatId, false),
      show: (chatId, shown) => opts.show(chatId, shown),
      ...opts.repo,
    });
    this.orchestrator = new Orchestrator({
      // A workspace holds one person's chats: a message waits for no other chat's turn, as theirs does on the Mac.
      maxConcurrent: Number.MAX_SAFE_INTEGER,
      isolated: {
        spawnTurn: (thread, input, onEvent, stopped) => {
          // Logged here, as the harness sent it: what the runner emits is clipped for the screen.
          const logged = (event: AgentEvent) => {
            if (!opts.spawn.dead() && inReply(event)) this.replies.append(thread.id, event);
            onEvent(event);
          };
          return spawnCloudTurn(opts.spawn, thread, input, logged, stopped, this.tools);
        },
      },
    });
    this.orchestrator.on((event) => this.onEvent(event));
  }

  private scope<T>(fn: () => T): T {
    return withAppDataDir(this.appData, fn);
  }

  private onEvent(event: OrchestratorEvent): void {
    if (this.opts.spawn.dead()) return;
    if (event.type === 'turn_output') {
      if (inReply(event.event)) this.live.set(event.threadId, applyAgentEvent(this.live.get(event.threadId) ?? [], event.event));
    }
    // A finished turn's reply is in the record by now.
    if (event.type === 'turn_started' || event.type === 'turn_finished') {
      this.live.delete(event.threadId);
      this.replies.clear(event.threadId);
    }
    if (event.type === 'turn_finished') this.tools.turnEnded(event.threadId);
    if (event.type === 'turn_started') this.opts.onTurnStarted(event.threadId, event.prompt);
    if (event.type === 'turn_finished') this.opts.onTurnFinished(event.threadId, event.exitCode, readThread(event.threadId)?.status === 'stopped');
  }

  /** This chat's record, made on its first message. `settings`: a prompt run's, for a new one only. */
  private ensure(chatId: string, title: string, settings?: ChatSettings): Thread {
    const prior = readThread(chatId);
    if (prior) return prior;
    const { boot, checkoutDir } = this.opts.spawn;
    const branch = boot.branch || 'main';
    const thread: Thread = {
      ...createEmptyThread({
        title,
        sourceType: 'branch',
        sourceRef: branch,
        branchName: branch,
        worktreePath: checkoutDir,
        repoPath: checkoutDir,
        ...chatAgent(boot.harness),
        // As the Mac resolved it at create (SL0).
        autonomy: cloudAutonomy(boot),
      }),
      id: chatId,
      ...(settings ? { model: settings.model, ...(settings.effort ? { effort: settings.effort } : {}), fast: settings.fast ?? false, planMode: settings.planMode ?? false } : {}),
    };
    writeThread(thread);
    return thread;
  }

  /**
   * F11: the chat as the Mac had it, made before its first turn here. What was
   * queued or asked there stays there, so it is not run or asked twice.
   */
  install(chatId: string, title: string, record: HandoffChat['record']): void {
    this.scope(() => {
      const fresh = this.ensure(chatId, title);
      // With no record to say what the Mac gives it, it gets Default permissions.
      if (!record) return writeThread({ ...fresh, autonomy: 'default' });
      const { boot, checkoutDir } = this.opts.spawn;
      const carried = installChatRecord(
        { version: CHAT_RECORD_VERSION, chatId, fields: record.fields, messages: record.messages as RecordMessage[] },
        { worktreePath: checkoutDir, repoPath: checkoutDir, autonomy: cloudAutonomy(boot) },
      );
      const { queue: _queue, queueAttachments: _attached, queuePerson: _person, agentBlock: _block, autonomy, agent: _agent, acpHarness: _acp, ...kept } = carried;
      // Each chat its own setting from the Mac, never above the workspace's (`installChatRecord`), whoever else shares it.
      writeThread({ ...fresh, ...kept, ...chatAgent(boot.harness), autonomy: autonomy ?? 'default', id: chatId, status: 'idle' });
    });
  }

  /** F11: the chat as it goes back to the Mac, with what still waits in its queue. */
  exportChat(chatId: string) {
    return this.scope(() => {
      const thread = readThread(chatId);
      if (!thread) return null;
      const { fields, messages } = exportChatRecord(thread);
      const harness = thread.agent === 'claude' || thread.agent === 'codex' ? thread.agent : null;
      return { chatId, title: thread.title, record: { fields, messages }, queued: [...(thread.queue ?? [])], harness, sessionId: thread.sessionId ?? null };
    });
  }

  /** A reply the machine stopped in the middle of goes into the record as far as it got. */
  private keepPartial(chatId: string): void {
    const thread = readThread(chatId);
    // Anything but the person's message last: the reply was stored before the turn could end.
    if (thread?.messages.at(-1)?.role !== 'user') return;
    const { parts, at } = this.replies.read(chatId);
    if (parts.length > 0) appendMessage(chatId, { role: 'agent', text: partsToAssistantText(parts), parts, ts: at });
  }

  /** At boot: a turn that was running when the machine stopped did not finish. */
  recover(): void {
    this.scope(() => {
      for (const chatId of this.replies.chats()) {
        this.keepPartial(chatId);
        this.replies.clear(chatId);
      }
      for (const thread of listThreads()) if (thread.status === 'running') writeCrashStop(thread.id, `${PROCESS_DIED_NOTE} (the workspace stopped)`);
    });
  }

  /**
   * At the first welcome: queues not parked by a stop start again, as after a
   * restart of the Mac app, and so does a message the workspace committed but
   * had not yet queued when the machine stopped.
   */
  async resume(kept: readonly Chat[]): Promise<void> {
    this.scope(() => this.orchestrator.adoptPersistedQueues());
    for (const chat of kept) {
      if (chat.state !== 'open') continue;
      const queued = this.queued(chat.chatId);
      for (const item of chat.queue) {
        const i = queued.indexOf(item.text);
        if (i >= 0) queued.splice(i, 1);
        else await this.send(chat.chatId, chat.title, item.text, item.run);
      }
    }
  }

  /**
   * Why the turn that just ended in this chat failed, in the record's words: the
   * error beside the reply, or the last paragraph of the reply, where the harness's
   * own error is. Null: it says nothing.
   */
  failure(chatId: string): string | null {
    return this.scope(() => {
      const thread = readThread(chatId);
      const last = thread?.messages.at(-1);
      const said = last?.role === 'agent' ? last.text.trim().split(/\n{2,}/).at(-1) : undefined;
      return thread?.lastError?.trim() || said || null;
    });
  }

  planMode(chatId: string): boolean {
    return this.scope(() => Boolean(readThread(chatId)?.planMode));
  }

  /** The chat's Plan mode, as the composer's switch sets it on the Mac. */
  setPlanMode(chatId: string, planMode: boolean, title = ''): void {
    this.scope(() => {
      if (planMode) this.ensure(chatId, title);
      if (readThread(chatId) && Boolean(readThread(chatId)!.planMode) !== planMode) updateThread(chatId, { planMode });
    });
  }

  /** Once, when the workspace host stops. */
  async close(): Promise<void> {
    await this.tools.stop();
  }

  /** Queue a message behind the running turn, or start one. */
  async send(chatId: string, title: string, text: string, extras?: SendExtras): Promise<void> {
    await this.scope(async () => {
      this.ensure(chatId, title, extras?.settings);
      // Always a list: with none, `send` takes the composer's, here files attached on the Mac and never sent.
      await this.orchestrator.send(chatId, text, { followUp: 'queue', attachments: extras?.attachments ?? [] });
    });
  }

  /** The messages waiting in this chat's queue. A copy: the record read here is core's cached one. */
  queued(chatId: string): string[] {
    return this.scope(() => [...(readThread(chatId)?.queue ?? [])]);
  }

  /** Take these messages out of the chat's queue: a Stop that reached them before their turn. */
  async unqueue(chatId: string, texts: string[]): Promise<void> {
    await this.scope(async () => {
      for (const text of texts) {
        const at = readThread(chatId)?.queue.indexOf(text) ?? -1;
        if (at >= 0) await this.orchestrator.removeQueuedMessage(chatId, at);
      }
    });
  }

  /** Empties the queue and leaves the chat as it stands, where a Stop would also mark it stopped. */
  emptyQueue(chatId: string): void {
    this.scope(() => {
      if (readThread(chatId)?.queue.length) updateThread(chatId, { queue: [], queueAttachments: [], queuePerson: undefined });
    });
  }

  /** Stopped with messages still queued: they wait for the next send, as on the Mac. */
  parked(chatId: string): boolean {
    return this.scope(() => readThread(chatId)?.status === 'stopped');
  }

  /** Stopped there, not by a return moving it or a crash: what waits behind it stays waiting on the Mac too. */
  stoppedThere(chatId: string): boolean {
    return this.scope(() => {
      const thread = readThread(chatId);
      return thread?.status === 'stopped' && thread.stop?.kind !== 'crash' && thread.stop?.reason !== MOVED_NOTE;
    });
  }

  /** The person's Stop. The queue stays unless `clearQueue`. */
  stop(chatId: string, opts: { clearQueue: boolean; reason?: string }): void {
    this.scope(() => {
      if (readThread(chatId)) this.orchestrator.stop(chatId, { ...opts, notifyParent: false });
    });
  }

  archive(chatId: string): void {
    this.stop(chatId, { clearQueue: true });
    this.scope(() => {
      if (readThread(chatId)) updateThread(chatId, { status: 'archived' });
    });
  }

  /** The chat's messages, with the running turn's so far, as the Mac's chat view shows it. */
  messages(chatId: string): ThreadMessage[] {
    return this.scope(() => {
      const thread = readThread(chatId);
      if (!thread) return [];
      const parts = this.live.get(chatId) ?? [];
      if (parts.length === 0) return thread.messages;
      return [...thread.messages, { role: 'agent', text: partsToAssistantText(parts), parts, ts: thread.updatedAt }];
    });
  }

  page(chatId: string, before?: number): TranscriptPage {
    return this.scope(() => {
      const thread = readThread(chatId);
      return transcriptPage(this.messages(chatId), { status: thread?.status ?? 'idle', lastError: thread?.lastError ?? null }, before);
    });
  }
}
