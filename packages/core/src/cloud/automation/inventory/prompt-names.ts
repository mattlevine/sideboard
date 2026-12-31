/**
 * What an automation's prompt says about files: the commands it writes out, the
 * files it names, which it says to run, and which it says to leave alone. Only
 * a command or "run …" makes a file the job's program; a name alone does not.
 */

export interface PromptWord {
  /** The file as written. */
  word: string;
  /** The sentence says not to. */
  negated: boolean;
  /** The sentence says to run it. */
  run: boolean;
}

export interface PromptNames {
  /** Command lines in backticks or fences, unless the sentence before says not to. */
  lines: string[];
  words: PromptWord[];
}

const NOT = /\b(?:never|do(?:es)? not|don['’]t|must not|mustn['’]t|should not|shouldn['’]t|cannot|can['’]t|no need to|ignore|avoid|except|excluding|skip|without|instead of|rather than|leave|off limits)\b/i;
const NOT_AFTER = /^[`'")\s]*(?:is|are|stays?)?\s*(?:off limits|private|not (?:to be|for))\b/i;
const RUN = /\b(?:run|runs|running|execute|executes|start|starts)\b[^.!?;\n]{0,40}$/i;
/** Where one thing said ends and another starts. */
const BOUNDARY = /[.!?;](?=\s|$)|\n/g;

const SEND = '(?=(?:send|post|message|report)\\w*\\b)';
/** Where a new thing is asked for in the same sentence, so what was said not to before does not reach it. */
const THEN_SEND = new RegExp(`\\b(?:and|but|then)\\s+(?:(?:then|just|only|instead|also)\\s+)?${SEND}`, 'gi');
const COMMA_SEND = new RegExp(`,\\s*(?:(?:then|just|only|instead|also)\\s+)?${SEND}`, 'gi');

/** Whether the sentence that leads to `at` says not to send there. `match`: what was found at `at`. */
export function saidNotToSend(text: string, at: number, match: string): boolean {
  const head = before(text, at);
  // The verb may be the start of what was found.
  const all = `${head}${head ? ' ' : ''}${match}`;
  // “Do not, ever, post” is one thing said; “Skip the summary, post” is two.
  const splits = /\b(?:not|never|don['’]t)\s*,/i.test(head) ? [THEN_SEND] : [THEN_SEND, COMMA_SEND];
  let from = 0;
  for (const pattern of splits) for (const m of all.matchAll(pattern)) if (m.index + m[0].length <= head.length + 1) from = Math.max(from, m.index + m[0].length);
  return NOT.test(head.slice(from));
}

/** The sentence up to `at`; for a block that starts its own line, the line that introduced it too. */
function before(text: string, at: number): string {
  let head = text.slice(Math.max(0, at - 300), at);
  head = head.replace(/[:\s`]+$/, '');
  let from = 0;
  for (const match of head.matchAll(BOUNDARY)) from = match.index + 1;
  return head.slice(from);
}

/** Whether the sentence that leads to `at` says not to. */
export const saidNot = (text: string, at: number): boolean => NOT.test(before(text, at));

export function promptNames(prompt: string): PromptNames {
  const lines: string[] = [];
  for (const m of prompt.matchAll(/```[\w-]*\n([\s\S]*?)```|`([^`\n]+)`/g)) {
    if (saidNot(prompt, m.index)) continue;
    lines.push(...(m[1] ?? m[2] ?? '').split('\n').filter((l) => l.trim()));
  }
  const words = [...prompt.matchAll(/(?:~\/|\/|\.\.?\/)?[\w@.+-]+(?:\/[\w@.+-]+)*/g)]
    .filter((m) => prompt.slice(m.index - 3, m.index) !== '://' && prompt[m.index - 1] !== '/')
    .flatMap((m) => {
      const word = m[0].replace(/[.]+$/, '');
      if (!/[\w-]\.[A-Za-z0-9]{1,8}$/.test(word) && !/^(~|\.\.?)?\/.+\/./.test(word)) return [];
      const said = before(prompt, m.index);
      const negated = NOT.test(said) || NOT_AFTER.test(prompt.slice(m.index + word.length, m.index + word.length + 40));
      return [{ word, negated, run: !negated && RUN.test(said) }];
    });
  return { lines, words };
}
