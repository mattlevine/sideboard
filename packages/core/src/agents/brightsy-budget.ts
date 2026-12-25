/**
 * Keep a Brightsy request within a size budget. Every request carries the whole
 * conversation, so one long turn can outgrow it on its own. Old tool output
 * goes first; a tool call is never separated from its result.
 */
import type { BrightsyMessage } from './brightsy-protocol.js';

/** What an older step's result or argument is cut to. */
const OLD_CHARS = 500;
const MIN_CHARS = 200;

const OMITTED = '(Earlier steps omitted for length)';

/** Characters of JSON, not counting image data (images are limited by count). */
export function brightsyMessageSize(message: BrightsyMessage): number {
  return JSON.stringify(message, (key, value: unknown) =>
    key === 'url' && typeof value === 'string' && value.startsWith('data:') ? '' : value,
  ).length;
}

const total = (messages: BrightsyMessage[]) =>
  messages.reduce((sum, message) => sum + brightsyMessageSize(message), 0);

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[${text.length - max} more characters]`;
}

/** Arguments must stay valid JSON. */
function clipArgs(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  try {
    const cut = JSON.stringify(JSON.parse(raw), (_key, value: unknown) =>
      typeof value === 'string' ? clip(value, max) : value,
    );
    if (cut.length <= max * 4) return cut;
  } catch {
    // Not JSON: replace it.
  }
  return JSON.stringify({ omitted: `${raw.length} characters of arguments` });
}

function shrink(message: BrightsyMessage, max: number): BrightsyMessage {
  if (message.role === 'tool') {
    const { trace: _trace, ...rest } = message;
    return { ...rest, content: clip(message.content, max) };
  }
  if (message.role === 'assistant') {
    return {
      ...message,
      content: message.content === null ? null : clip(message.content, max),
      ...(message.tool_calls
        ? {
            tool_calls: message.tool_calls.map((call) => ({
              ...call,
              function: { ...call.function, arguments: clipArgs(call.function.arguments, max) },
            })),
          }
        : {}),
    };
  }
  return message;
}

/** A message, or an assistant's tool calls with the results that answer them. */
function toSteps(messages: BrightsyMessage[]): BrightsyMessage[][] {
  const steps: BrightsyMessage[][] = [];
  for (const message of messages) {
    const last = steps.at(-1);
    if (message.role === 'tool' && last) last.push(message);
    else steps.push([message]);
  }
  return steps;
}

/**
 * `messages` cut to `maxChars`, or as given when they already fit. `pinned`
 * messages (the request being answered, a summary) are kept whole.
 */
export function fitBrightsyMessages(
  messages: BrightsyMessage[],
  maxChars: number,
  pinned: ReadonlySet<BrightsyMessage> = new Set(),
): BrightsyMessage[] {
  let size = total(messages);
  if (size <= maxChars) return messages;
  const steps = toSteps(messages);
  const isPinned = (step: BrightsyMessage[]) => step.some((m) => pinned.has(m));
  let latest = steps.length - 1;
  while (latest >= 0 && (isPinned(steps[latest]!) || steps[latest]![0]!.role === 'user')) latest--;
  const replace = (i: number, next: BrightsyMessage[]) => {
    size += total(next) - total(steps[i]!);
    steps[i] = next;
  };

  // 1. Cut older steps' output and arguments, oldest first.
  for (let i = 0; i < steps.length && size > maxChars; i++) {
    if (i !== latest && !isPinned(steps[i]!)) replace(i, steps[i]!.map((m) => shrink(m, OLD_CHARS)));
  }
  // 2. Drop older steps, oldest first, leaving one note. What follows the
  // latest step (its images) stays.
  let noted = false;
  const older = latest >= 0 ? latest : steps.length;
  for (let i = 0; i < older && size > maxChars; i++) {
    if (isPinned(steps[i]!)) continue;
    replace(i, noted ? [] : [{ role: 'user', content: [{ type: 'text', text: OMITTED }] }]);
    noted = true;
  }
  // 3. The latest step alone is too big: share what is left between its parts.
  if (size > maxChars && latest >= 0) {
    const room = maxChars - (size - total(steps[latest]!));
    let share = Math.max(MIN_CHARS, Math.floor(room / steps[latest]!.length));
    const original = steps[latest]!;
    replace(latest, original.map((m) => shrink(m, share)));
    while (size > maxChars && share > MIN_CHARS) {
      share = Math.max(MIN_CHARS, Math.floor(share / 2));
      replace(latest, original.map((m) => shrink(m, share)));
    }
  }
  return steps.flat();
}
