export type OpenedMessage = {
  /** Stable message id from the Mac. An older Mac sends none, and the bubble falls back to its position. */
  id?: string;
  role: 'user' | 'agent';
  text: string;
  streaming?: boolean;
  apps?: Array<{ id: string; tool: string }>;
  /** Worktree-relative images a tool read or wrote that turn. Fetched lazily over `media`. */
  images?: string[];
};

export type OpenedBubble = {
  id: string;
  role: 'user' | 'agent';
  text: string;
  streaming?: boolean;
  apps?: Array<{ id: string; tool: string }>;
  /** Worktree-relative images a tool read or wrote that turn. Fetched lazily over `media`. */
  images?: string[];
};

/** Server snapshot for a chat the phone just opened. Replaces any cached bubbles. */
export function openedTranscript(
  chatId: string,
  messages: OpenedMessage[] | undefined,
  status: string | undefined,
): { bubbles: OpenedBubble[]; questions: null; working: boolean; activity: string } {
  const working = status === 'running' || status === 'queued';
  const bubbles = (Array.isArray(messages) ? messages : []).map((message, index) => ({
    id: `${chatId}-${message.id ?? index}`,
    role: message.role,
    text: message.text,
    ...(message.streaming ? { streaming: true as const } : {}),
    ...(message.apps?.length ? { apps: message.apps } : {}),
    ...(message.images?.length ? { images: message.images } : {}),
  }));
  return { bubbles, questions: null, working, activity: '' };
}

/**
 * `opened` with `refresh` for the chat already on screen: the Mac changed which
 * tools get card slots. Only the transcript changes (no sheet, pane, or screen
 * reset), and a pending question stays (the Mac does not re-send the ask).
 */
export function refreshedTranscript<Q>(
  current: { questions: Q | null } | undefined,
  chatId: string,
  messages: OpenedMessage[] | undefined,
  status: string | undefined,
): { bubbles: OpenedBubble[]; questions: Q | null; working: boolean; activity: string } {
  return { ...openedTranscript(chatId, messages, status), questions: current?.questions ?? null };
}

export function pushBubble(bubbles: OpenedBubble[], role: OpenedBubble['role'], text: string): OpenedBubble[] {
  if (!text.trim()) return bubbles;
  return [...bubbles, { id: `${Date.now()}-${bubbles.length}`, role, text }];
}

export function settleBubbles(bubbles: OpenedBubble[]): OpenedBubble[] {
  if (!bubbles.some((bubble) => bubble.streaming)) return bubbles;
  return bubbles.map((bubble) => (bubble.streaming ? { ...bubble, streaming: false } : bubble));
}

export function applyStream(
  current: { bubbles: OpenedBubble[]; questions: unknown; working: boolean; activity?: string },
  text: string,
  activity: string,
) {
  const bubbles = current.bubbles.slice();
  const trimmed = text.trim();
  if (trimmed) {
    const last = bubbles[bubbles.length - 1];
    if (last?.streaming) bubbles[bubbles.length - 1] = { ...last, text: trimmed };
    else bubbles.push({ id: `live-${Date.now()}-${bubbles.length}`, role: 'agent', text: trimmed, streaming: true });
  }
  return { ...current, bubbles, questions: null, working: true as const, activity };
}

export function finishAgent(
  bubbles: OpenedBubble[],
  text: string,
  apps?: OpenedBubble['apps'],
  images?: OpenedBubble['images'],
): OpenedBubble[] {
  const trimmed = text.trim();
  const last = bubbles[bubbles.length - 1];
  const extra = {
    ...(apps?.length ? { apps } : {}),
    ...(images?.length ? { images } : {}),
  };
  const hasExtra = Boolean(apps?.length || images?.length);
  if (last?.streaming) {
    if (!trimmed && !hasExtra) return bubbles.slice(0, -1);
    return [...bubbles.slice(0, -1), { ...last, text: trimmed, streaming: false, ...extra }];
  }
  if (!trimmed && hasExtra) {
    return [...bubbles, { id: `app-${bubbles.length}`, role: 'agent', text: '', ...extra }];
  }
  const next = pushBubble(bubbles, 'agent', trimmed);
  if (!hasExtra || next === bubbles) return next;
  const added = next[next.length - 1];
  if (!added) return next;
  return [...next.slice(0, -1), { ...added, ...extra }];
}

/** True when this empty ask is finishing a live turn, not reopening a picker. */
export function phoneAskIsLive(input: {
  working?: boolean;
  bubbles?: Array<{ streaming?: boolean }>;
  status?: string;
}): boolean {
  if (input.working) return true;
  if (input.bubbles?.some((bubble) => bubble.streaming)) return true;
  return input.status === 'running' || input.status === 'queued';
}

/** Sidebar patch for a finished assistant row or an ask. Empty ask text is a question refresh. */
export function phoneTurnPatch(
  op: 'assistant' | 'ask',
  text: string,
  opts?: { live?: boolean },
): { refreshQuestionsOnly: boolean; status?: 'idle'; preview?: string } {
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, 90);
  if (op === 'ask' && !preview) {
    if (opts?.live) return { refreshQuestionsOnly: false, status: 'idle' };
    return { refreshQuestionsOnly: true };
  }
  return { refreshQuestionsOnly: false, status: 'idle', ...(preview ? { preview } : {}) };
}

/** Apply a finished turn. An ask with no text keeps the bubbles and preview. */
export function applyPhoneTurn<Q>(
  current: { bubbles: OpenedBubble[]; questions: Q | null; working: boolean; activity?: string },
  input: {
    op: 'assistant' | 'ask';
    text: string;
    apps?: OpenedBubble['apps'];
    images?: OpenedBubble['images'];
    questions?: Q | null;
  },
): { bubbles: OpenedBubble[]; questions: Q | null; working: boolean; activity: string } {
  if (input.op === 'ask' && !input.text.trim()) {
    return {
      bubbles: settleBubbles(current.bubbles),
      questions: input.questions ?? null,
      working: false,
      activity: '',
    };
  }
  return {
    bubbles:
      input.op === 'assistant'
        ? finishAgent(current.bubbles, input.text, input.apps, input.images)
        : finishAgent(current.bubbles, input.text),
    questions: input.op === 'ask' ? (input.questions ?? null) : null,
    working: false,
    activity: '',
  };
}

/**
 * Bubbles whose turn screenshots load without a tap: the newest `count` that have any.
 * Older ones wait for a tap so opening a long chat does not pull every image over the relay.
 */
export function autoLoadImageBubbles(bubbles: OpenedBubble[], count = 2): Set<string> {
  const out = new Set<string>();
  for (let i = bubbles.length - 1; i >= 0 && out.size < count; i--) {
    const bubble = bubbles[i];
    if (bubble?.images?.length) out.add(bubble.id);
  }
  return out;
}

/** In an auto-load turn only the last image loads on its own, so ten screenshots are not ten fetches. */
export function toolImageAutoLoads(paths: string[], path: string): boolean {
  return paths.length > 0 && paths[paths.length - 1] === path;
}

/** A bubble in select-text mode, with the text it showed and whether a turn was running then. */
export type TextTool = { id: string; text: string; working: boolean };

/**
 * Select-text mode while it still points at the same message. An older Mac's
 * `opened` ids are positions, so a refresh that renumbers the bubbles would
 * otherwise move the raw-text view onto another message (a table then shows as
 * `|` lines). It also ends when a turn starts after it was opened.
 */
export function liveTextTool(
  tool: TextTool | null,
  transcript: { bubbles: Array<{ id: string; text: string }>; working: boolean },
): TextTool | null {
  if (!tool) return null;
  if (transcript.working && !tool.working) return null;
  return transcript.bubbles.some((bubble) => bubble.id === tool.id && bubble.text === tool.text) ? tool : null;
}

/**
 * Open select-text for a held bubble only if the transcript on screen still has
 * that id showing that text. A hold that began on another message (the list
 * changed under the finger) opens nothing.
 */
export function startTextTool(
  transcript: { bubbles: Array<{ id: string; text: string }>; working: boolean },
  held: { id: string; text: string },
): TextTool | null {
  const shown = transcript.bubbles.find((bubble) => bubble.id === held.id);
  return shown && shown.text === held.text ? { id: held.id, text: held.text, working: transcript.working } : null;
}
