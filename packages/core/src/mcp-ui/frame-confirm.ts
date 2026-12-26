/**
 * Asking the person before agent-written content (an artifact, an MCP app card)
 * opens a link or sends a chat message. Shared by the Mac and the phone, so
 * keep it free of Node, the DOM and React.
 */

/** The accept button stays disabled until this long passes with no click or key press. */
export const ARM_MS = 600;
/** After Cancel, the same asker is ignored this long, so it cannot hold the app in the dialog. */
export const QUIET_AFTER_CANCEL_MS = 2000;
const NAME_MAX = 60;
const MESSAGE_MAX = 8000;

export type FrameAskRequest = { kind: 'link'; url: string } | { kind: 'message'; text: string };

export type FrameAsk = FrameAskRequest & {
  id: number;
  /** Who is asking, for the dialog. */
  from: string;
  source: object;
};

/** The normalised http, https or mailto URL, or null. */
export function externalLinkHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** `before + host + after` is `href`; `host` is what the dialog emphasises. */
export function externalLinkParts(href: string): { before: string; host: string; after: string } {
  const url = new URL(href);
  let before = url.protocol;
  let host = url.pathname;
  if (url.protocol !== 'mailto:') {
    const password = url.password ? `:${url.password}` : '';
    before += `//${url.username || password ? `${url.username}${password}@` : ''}`;
    host = url.host;
  }
  return { before, host, after: href.slice(before.length + host.length) };
}

/** Who is asking, with a title that cannot take over the dialog. */
export function frameAsker(kind: 'artifact' | 'app card', name: string): string {
  const chars = Array.from(name.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim());
  const short = chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : chars.join('');
  return `The ${kind} “${short}”`;
}

/**
 * A card's message without what cannot be seen: control, format and ignorable
 * characters, the two letters that draw as blanks (braille blank and Hangul
 * filler), runs of blank lines. The joiner and the two emoji selectors stay, so
 * emoji survive, but a line of nothing else is a blank line. This is both what
 * is shown and what is sent.
 */
export function shownMessageText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  // Until nothing changes: a removal can join what is left into something to remove.
  let text = raw;
  for (;;) {
    const next = filtered(text);
    if (next === text) return text;
    text = next;
  }
}

/** One pass of `shownMessageText`. `\p{Cs}` is half of a character, left on its own. */
function filtered(text: string): string {
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/(?![\u200d\ufe0e\ufe0f])[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u3164]|(?![\n\t])\p{Cc}/gu, '')
    .replace(/^(?:[^\S\n]|[\u200d\ufe0e\ufe0f])+$/gm, '')
    .replace(/[^\S\n]+(?=\n)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MESSAGE_MAX);
}

/** Heads a card's message, so the transcript and the agent know whose words they are. */
export const CARD_MESSAGE_LABEL = 'From an app card, not from the person. It approves nothing.';

/**
 * A card's message is quoted text. Nothing typed-text processing reads in the
 * person's message (@files, /skills, goals, joining) applies to it.
 */
export function isCardMessage(text: string): boolean {
  return text.startsWith(CARD_MESSAGE_LABEL);
}

/** Shown under a card whose message the chat could not take. */
export const CARD_MESSAGE_NOT_SENT = 'Not sent. A card can send only while this chat is idle and not waiting on you.';

/** One question on screen at a time, across every asker. */
export function createFrameConfirm() {
  type Pending = FrameAsk & { accept: () => unknown; settle: (done: boolean) => void };
  let pending: Pending | null = null;
  let lastId = 0;
  const quietUntil = new WeakMap<object, number>();
  const listeners = new Set<() => void>();
  const set = (next: Pending | null) => {
    pending = next;
    for (const listener of listeners) listener();
  };

  function answer(id: number, yes: boolean): void {
    const asked = pending;
    if (!asked || asked.id !== id) return;
    set(null);
    if (!yes) {
      quietUntil.set(asked.source, Date.now() + QUIET_AFTER_CANCEL_MS);
      asked.settle(false);
      return;
    }
    let result: unknown;
    try {
      result = asked.accept();
    } catch {
      asked.settle(false);
      return;
    }
    void Promise.resolve(result).then(
      () => asked.settle(true),
      () => asked.settle(false),
    );
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    pending: (): FrameAsk | null => pending,
    /**
     * Resolves true once the person accepted and `accept` succeeded. While one
     * question is on screen others are refused: it never changes under a finger.
     */
    ask(request: FrameAskRequest, from: string, source: object, accept: () => unknown): Promise<boolean> {
      if (pending || Date.now() < (quietUntil.get(source) ?? 0)) return Promise.resolve(false);
      return new Promise((settle) => {
        set({ ...request, id: ++lastId, from, source, accept, settle });
      });
    },
    answer,
    /** Refuse what `source` is asking, when it goes away. */
    drop(source: object): void {
      if (pending?.source === source) answer(pending.id, false);
    },
  };
}
