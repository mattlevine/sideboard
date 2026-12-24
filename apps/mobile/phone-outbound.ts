import type { Dispatch, SetStateAction } from 'react';
import type { ComposerOptions, FileChip, LinkChip } from './chat-ui';
import { phoneSendExtras, type PhoneCodeSelection } from './phone-code-ref';
import type { PhoneDoneWhenChoice } from './phone-done-when';
import type { PhoneChat } from './phone-chrome';
import type { PhonePermission, PhonePermissionDecision, PhoneReviewPr } from './phone-prompts';
import { pushBubble, settleBubbles, type OpenedBubble } from './transcript';

type SendTranscript = {
  bubbles: OpenedBubble[];
  questions: unknown;
  working: boolean;
  activity?: string;
};

const EMPTY: SendTranscript = { bubbles: [], questions: null, working: false };

type CodeRef = PhoneCodeSelection & { id: string };

/** Resume the Mac link, then send. Same path as a composer send. */
export function sendOrResume(
  payload: object,
  link: {
    attached: boolean;
    send: (payload: object) => void;
    scheduleResume: () => void;
    queue: (payload: object) => void;
    token: string | undefined;
  },
) {
  if (link.attached) {
    link.send(payload);
    return;
  }
  link.queue(payload);
  if (link.token) link.send({ type: 'resume', sessionToken: link.token });
  link.scheduleResume();
}

/** Open the checkout for a Needs you PR, or create one from that pull request. */
export function reviewPrCommand(pr: PhoneReviewPr): object {
  if (pr.chatId) return { op: 'open', chatId: pr.chatId };
  return {
    op: 'create',
    where: 'project',
    repoPath: pr.repoPath,
    sourceType: 'pr',
    sourceRef: String(pr.number),
    title: pr.title,
    reuseExisting: true,
  };
}

export function parsePhoneReviews(control: {
  reviews?: unknown;
  reviewsError?: unknown;
  reviewsReady?: unknown;
}): { reviews: PhoneReviewPr[]; error: string | null; ready: boolean } | null {
  if (control.reviewsReady !== true && !Array.isArray(control.reviews)) return null;
  const reviews: PhoneReviewPr[] = [];
  if (Array.isArray(control.reviews)) {
    for (const raw of control.reviews) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Partial<PhoneReviewPr>;
      if (typeof row.repoPath !== 'string' || !row.repoPath.trim()) continue;
      if (typeof row.repoName !== 'string' || !row.repoName.trim()) continue;
      if (typeof row.number !== 'number' || !Number.isFinite(row.number) || row.number <= 0) continue;
      if (typeof row.title !== 'string' || !row.title.trim()) continue;
      if (typeof row.url !== 'string' || !row.url.trim()) continue;
      reviews.push({
        repoPath: row.repoPath,
        repoName: row.repoName,
        number: row.number,
        title: row.title,
        url: row.url,
        ...(typeof row.chatId === 'string' && row.chatId ? { chatId: row.chatId } : {}),
      });
    }
  }
  const error =
    typeof control.reviewsError === 'string' && control.reviewsError.trim()
      ? control.reviewsError.trim()
      : null;
  return { reviews, error, ready: control.reviewsReady === true };
}

function clearListBlock(chatId: string, patchChat: (chatId: string, patch: Partial<PhoneChat>) => void) {
  patchChat(chatId, {
    needsYou: undefined,
    blockedReason: undefined,
    ask: undefined,
    permission: undefined,
    plan: undefined,
    decision: undefined,
    proof: undefined,
    doneWhen: undefined,
    status: 'running',
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Composer send plus Needs you answers from the list. Lives outside App.tsx
 * so that screen can stay under the line cap.
 */
export function usePhoneOutbound<T extends SendTranscript>(input: {
  activeChatIdRef: { current: string | null };
  files: FileChip[];
  links: LinkChip[];
  codeRefs: CodeRef[];
  pinTranscriptRef: { current: boolean };
  setTranscripts: Dispatch<SetStateAction<Record<string, T>>>;
  setDraft: (value: string) => void;
  setFiles: Dispatch<SetStateAction<FileChip[]>>;
  setLinks: Dispatch<SetStateAction<LinkChip[]>>;
  setCodeRefs: Dispatch<SetStateAction<CodeRef[]>>;
  patchChat: (chatId: string, patch: Partial<PhoneChat>) => void;
  chatOptions: Record<string, ComposerOptions>;
  command: (payload: object) => object;
  attachedRef: { current: boolean };
  send: (payload: object) => void;
  scheduleResume: () => void;
  pendingSendRef: { current: object | null };
  token: () => string | undefined;
  setPermissionByChat: Dispatch<SetStateAction<Record<string, PhonePermission | null>>>;
}) {
  const deliver = (payload: object) => {
    sendOrResume(payload, {
      attached: input.attachedRef.current,
      send: input.send,
      scheduleResume: input.scheduleResume,
      queue: (body) => {
        input.pendingSendRef.current = body;
      },
      token: input.token(),
    });
  };

  const sendText = (text: string) => {
    const body = text.trim();
    const id = input.activeChatIdRef.current;
    const extras = phoneSendExtras(input.files, input.links, input.codeRefs);
    const stopping = body.toLowerCase() === 'stop';
    if ((!body && !extras.attached) || !id) return;
    const bubble = [body, ...extras.names].filter(Boolean).join('\n');
    if (!stopping) input.pinTranscriptRef.current = true;
    input.setTranscripts((prev) => {
      const current = prev[id] ?? (EMPTY as T);
      return {
        ...prev,
        [id]: stopping
          ? {
              ...current,
              bubbles: settleBubbles(current.bubbles),
              questions: null,
              working: false,
              activity: '',
            }
          : {
              bubbles: pushBubble(settleBubbles(current.bubbles), 'user', bubble),
              questions: null,
              working: true,
              activity: '',
            },
      } as Record<string, T>;
    });
    if (!stopping) {
      input.setDraft('');
      input.setFiles([]);
      input.setLinks([]);
      input.setCodeRefs([]);
      input.patchChat(id, { status: 'running', updatedAt: new Date().toISOString() });
    }
    const options = input.chatOptions[id];
    deliver(
      input.command(
        stopping
          ? { op: 'stop', chatId: id }
          : {
              op: 'prompt',
              chatId: id,
              text: body,
              ...extras.payload,
              ...(options ?? {}),
            },
      ),
    );
  };

  /**
   * An ask's answer in the open chat. Unlike `sendText` it is not the composer:
   * the draft and its attachments stay, and the text is never read as a command
   * ("stop" is an answer like any other).
   */
  const sendAnswer = (text: string) => {
    const body = text.trim();
    const id = input.activeChatIdRef.current;
    if (!body || !id) return;
    input.pinTranscriptRef.current = true;
    input.setTranscripts((prev) => {
      const current = prev[id] ?? (EMPTY as T);
      return {
        ...prev,
        [id]: {
          ...current,
          bubbles: pushBubble(settleBubbles(current.bubbles), 'user', body),
          questions: null,
          working: true,
          activity: '',
        },
      } as Record<string, T>;
    });
    input.patchChat(id, { status: 'running', updatedAt: new Date().toISOString() });
    deliver(input.command({ op: 'prompt', chatId: id, text: body, ...(input.chatOptions[id] ?? {}) }));
  };

  /** `sendId` asks the Mac for a `received` ack (Proof's Sending… state). */
  const answerFromList = (chatId: string, text: string, opts?: { planMode?: false; sendId?: string }) => {
    const body = text.trim();
    if (!chatId || !body) return;
    clearListBlock(chatId, input.patchChat);
    deliver(
      input.command({
        op: 'prompt',
        chatId,
        text: body,
        ...(opts?.planMode === false ? { planMode: false } : {}),
        ...(opts?.sendId ? { sendId: opts.sendId } : {}),
      }),
    );
  };

  const decideFromList = (chatId: string, id: string, decision: PhonePermissionDecision) => {
    if (!chatId || !id) return;
    clearListBlock(chatId, input.patchChat);
    input.setPermissionByChat((prev) => ({ ...prev, [chatId]: null }));
    deliver(input.command({ op: 'permission', chatId, id, decision }));
  };

  /** A Done-when row's answer. Accepting starts no turn, so the chat does not read as running. */
  const doneWhenFromList = (chatId: string, choice: PhoneDoneWhenChoice, at: string) => {
    if (!chatId) return;
    if (choice === 'send-back') clearListBlock(chatId, input.patchChat);
    else input.patchChat(chatId, { needsYou: undefined, blockedReason: undefined, proof: undefined, doneWhen: undefined });
    deliver(input.command({ op: 'done-when', chatId, choice, at }));
  };

  return { sendText, sendAnswer, answerFromList, decideFromList, doneWhenFromList };
}

/**
 * Schema submit from the Needs you list. Wording matches
 * `phoneSchemaSubmitText` / `omittedFieldNote` in packages/core/src/remote/phone-outbound.ts.
 */
export function schemaDecisionPrompt(
  title: string,
  fields: Array<{ label: string; value: string }>,
  omitted?: string[],
): string {
  const name = title.replace(/\s+/g, ' ').trim() || 'the form';
  const lines = fields.map((field) => {
    const label = field.label.replace(/\s+/g, ' ').trim() || 'Field';
    const value = field.value.replace(/\s+/g, ' ').trim().slice(0, 200);
    return `- ${label}: ${value || '—'}`;
  });
  const names = (omitted ?? []).map((label) => label.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const shown = names.slice(0, 12);
  const rest = names.length - shown.length;
  const note = names.length
    ? `Not shown on the phone: ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`
    : '';
  const head = lines.length
    ? `Submitted the schema form "${name}":\n${lines.join('\n')}`
    : `The schema form "${name}" reached Needs you without its fields, so nothing was filled in. Ask for the values in chat.`;
  return note ? `${head}\n${note}` : head;
}
