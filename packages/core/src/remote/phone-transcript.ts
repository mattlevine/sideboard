import { toolImagePaths } from '../agents/tool-images.js';
import { isJobContinuePrompt } from '../mcp/wait-for-job.js';
import type { Thread } from '../types/thread.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { phoneArtifactText } from './phone-artifact.js';
import { phoneMcpApps, phoneMcpProjectDirs, type PhoneMcpAppRef } from './phone-mcp-ui.js';
export {
  parsePhoneMcpUi,
  type PhoneMcpAppsField,
  type PhoneMcpUiReply,
  type PhoneMcpUiRequest,
} from './phone-mcp-ui.js';
import { phoneStreamFrame } from './phone-stream.js';

export interface PhoneTranscriptMessage {
  /**
   * Stable across refreshes (the message's timestamp), so the phone keys a
   * bubble by message, not by its place in the 40-message window.
   */
  id?: string;
  role: 'user' | 'agent';
  text: string;
  streaming?: boolean;
  /** Finished Claude MCP tools the phone can render. */
  apps?: PhoneMcpAppRef[];
  /**
   * Worktree-relative images a finished tool read or wrote that turn (a screenshot),
   * minus any the reply draws inline. The phone fetches each over the E2E `media` op.
   */
  images?: string[];
}

const PHONE_USER_PREFIX = 'Phone\n\n';
const TRANSCRIPT_LIMIT = 40;
const MESSAGE_LIMIT = 4_000;
/** Same prefix the desktop transcript hides (`looksLikeAutoContinuePrompt`). */
const CRASH_CONTINUE_PREFIX = 'The previous agent process ended before it finished.';

/** Host keep-alive queued after a crash or a detached job — not something the person typed. */
export function isHostContinuePrompt(text: string): boolean {
  const trimmed = text.trim();
  return isJobContinuePrompt(trimmed) || trimmed.startsWith(CRASH_CONTINUE_PREFIX);
}

export function phoneVisibleText(role: 'user' | 'agent', text: string): string {
  const trimmed = text.trim();
  if (role === 'user' && trimmed.startsWith(PHONE_USER_PREFIX)) {
    return trimmed.slice(PHONE_USER_PREFIX.length).trim();
  }
  return trimmed;
}

export function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

/**
 * Persisted bubbles, plus the in-progress answer when a turn is still running.
 * That tail is not on the thread until the turn finishes, so a phone that
 * opens the chat mid-turn would otherwise stop at the last completed message.
 */
function withLiveTail(thread: Thread, messages: PhoneTranscriptMessage[]): PhoneTranscriptMessage[] {
  if (thread.status !== 'running' && thread.status !== 'queued') return messages;
  const text = clip(phoneStreamFrame(readTurnLiveParts(thread.id)).text.trim(), MESSAGE_LIMIT);
  if (!text) return messages;
  const last = messages[messages.length - 1];
  if (last?.role === 'agent' && last.text === text) {
    return last.streaming ? messages : [...messages.slice(0, -1), { ...last, streaming: true }];
  }
  return [...messages, { id: 'live', role: 'agent', text, streaming: true }];
}

/** `ts` names a message. Two rows saved in the same millisecond get a suffix. */
function messageIds(): (ts: string) => string {
  const seen = new Map<string, number>();
  return (ts) => {
    const n = seen.get(ts) ?? 0;
    seen.set(ts, n + 1);
    return n ? `${ts}~${n}` : ts;
  };
}

export function listPhoneMessages(thread: Thread): PhoneTranscriptMessage[] {
  const out: PhoneTranscriptMessage[] = [];
  const idFor = messageIds();
  for (const message of thread.messages) {
    if (message.role !== 'user' && message.role !== 'agent') continue;
    // Desktop omits origin:'continue'. Match the text too when an older row has no origin.
    if (message.origin === 'continue' || (message.role === 'user' && isHostContinuePrompt(message.text))) {
      continue;
    }
    const names = (message.attachments ?? []).map((item) => item.name.trim()).filter(Boolean);
    const visible = [phoneVisibleText(message.role, message.text), names.length ? names.join(', ') : '']
      .filter(Boolean)
      .join('\n');
    const cut =
      message.role === 'agent' ? phoneArtifactText(visible, message.parts, MESSAGE_LIMIT) : clip(visible, MESSAGE_LIMIT);
    // Added after the cut, so a long message cannot lose it.
    const text = message.cardContext ? [cut, '_App card added context_'].filter(Boolean).join('\n') : cut;
    const apps = message.role === 'agent' ? phoneMcpApps(thread.agent, message.parts, phoneMcpProjectDirs(thread)) : [];
    const images =
      message.role === 'agent' ? toolImagePaths(message.parts, thread.worktreePath, message.text) : [];
    if (!text && apps.length === 0 && images.length === 0) continue;
    out.push({
      id: idFor(message.ts),
      role: message.role,
      text,
      ...(apps.length ? { apps } : {}),
      ...(images.length ? { images } : {}),
    });
  }
  const live = withLiveTail(thread, out);
  thread.queue.forEach((prompt, index) => {
    if (isHostContinuePrompt(prompt)) return;
    const text = clip(phoneVisibleText('user', prompt), MESSAGE_LIMIT);
    if (text) live.push({ id: `queue-${index}`, role: 'user', text });
  });
  return live.slice(-TRANSCRIPT_LIMIT);
}
