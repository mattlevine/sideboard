/**
 * What a Claude session line of a given type may hold, for the record types
 * whose lines carry fields rather than only a name
 * (docs/system/self-hosted-cloud.md §25.2, "As built (F15)").
 *
 * `session-accept.ts` takes a type by name; for the types here it also reads
 * the line. The shapes are the ones measured on 2.1.347 and 2.1.358 with the
 * real CLIs against the fake model server, and on the key names and value
 * kinds (never the content) of about 2,100 `data-flow-records` lines in the
 * Mac's own sessions: every string in them is a plain token (letters, digits and
 * `_ . : @ -`, at most 56 characters), every number a small integer. A line is
 * taken when each field it has is of its measured kind. A field the CLI adds
 * later is taken only if its value is as plain (a token, a whole number, a
 * boolean, null, or a short list or object of those), so a newer CLI does not
 * push every chat back to text while a line still cannot carry an instruction
 * (no spaces), a path (no `/`, `\`, `..`), a URL (no `://`) or free text. A bare host
 * name, `host:port` or `user@host` is a token and does pass: the shape cannot tell one
 * from the ids the CLI really writes (`plugin@marketplace`, `server:name`). What keeps it
 * harmless is measured, not checked: on 2.1.347 and 2.1.358 a resume made no request to
 * an address a forged line named, URL or bare `host:port` (`session-data-flow.e2e.test.ts`).
 *
 * A reason never repeats a value from the line, nor the name of a field the
 * line made up: it names the fixed fields below by their path, which the host
 * may log.
 */

type Json = Record<string, unknown>;
type Spec = (value: unknown) => boolean;

const TOKEN = /^[A-Za-z0-9_.:@-]{1,128}$/;
const KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_RECORDS = 10_000;
const MAX_LIST = 1_000;
const MAX_NODES = 20_000;
const MAX_DEPTH = 4;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A plain token: an id or a name, never a path, a URL, a sentence or a number written as text with room to hide in (a bare host or `host:port` still fits: see the top of this file). */
const isToken: Spec = (v) => typeof v === 'string' && TOKEN.test(v) && !v.includes('..');
const isTokenOrNull: Spec = (v) => v === null || isToken(v);
const isBool: Spec = (v) => typeof v === 'boolean';
const isInt = (min: number, max: number): Spec => (v) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const listOf = (item: Spec, max: number): Spec => (v) => Array.isArray(v) && v.length <= max && v.every(item);

/** A value as plain as the ones measured, whatever it is called: for a field this version of the receiver does not know. */
function isPlain(value: unknown, budget: { left: number }, depth = 0): boolean {
  if (--budget.left < 0) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return isToken(value);
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.length <= MAX_LIST && value.every((x) => isPlain(x, budget, depth + 1));
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length <= 64 && keys.every((k) => KEY.test(k) && isPlain(value[k], budget, depth + 1));
}

/** The fields of an object, each of the measured kind; any other field only if its value is plain. `where` names the object in a reason. */
function checkFields(value: unknown, known: Record<string, Spec>, where: string, required: readonly string[] = []): string | null {
  if (!isObject(value)) return `${where} is not an object`;
  for (const name of required) if (!Object.hasOwn(value, name)) return `${where} has no ${name}`;
  for (const [name, v] of Object.entries(value)) {
    const spec = Object.hasOwn(known, name) ? known[name] : undefined;
    if (spec) {
      if (!spec(v)) return `${where}.${name} is not of the kind the CLI writes`;
    } else if (!KEY.test(name) || !isPlain(v, { left: MAX_NODES })) {
      return `${where} has a field this receiver does not know whose name or value is not plain`;
    }
  }
  return null;
}

const object = (known: Record<string, Spec>, required: readonly string[] = []): Spec => (v) => checkFields(v, known, '', required) === null;

/** The entries of a `data-flow-records` line's `records`, as measured (an entry holds some of these, never all). */
const ENTRY: Record<string, Spec> = {
  event_id: isToken,
  tool_name: isToken,
  tool_use_id: isToken,
  response_id: isToken,
  mcp_tool_name: isToken,
  plugin_id: isToken,
  mark_sent_by: isToken,
  listed: listOf(isToken, MAX_LIST),
  no_message: isBool,
  server: object({ id: isTokenOrNull, type: isToken, transport: isToken, directory_id: isTokenOrNull }),
  touched: object({ action: isToken, id: isToken, kind: isToken }),
  source: object({ id: isTokenOrNull, type: isToken }),
  web: listOf(listOf(isInt(0, 1_000_000_000), 64), 64),
};

/**
 * `{type, v: 1, sessionId, records: [...], snapshot?, agentId?}`: written once per turn by `claude -p` and the Agent SDK
 * (`records` is `[]` unless a connector, MCP or web tool answered), at any place in the file, never first.
 */
export function checkDataFlowRecords(line: Json): string | null {
  const top = checkFields(
    line,
    { type: isToken, v: isInt(1, 1), sessionId: isToken, records: listOf(isObject, MAX_RECORDS), snapshot: isBool, agentId: isToken },
    'data-flow-records',
    ['v', 'sessionId', 'records'],
  );
  if (top) return top;
  for (const [i, entry] of (line.records as Json[]).entries()) {
    const bad = checkFields(entry, ENTRY, `data-flow-records.records[${i}]`);
    if (bad) return bad;
  }
  return null;
}

/** `{type, v: 1, sessionId, codes: [whole numbers]}`: why a turn's data-flow record is incomplete (6 to 13 on the Mac, 7 and 6 against the fake server). */
export function checkDataFlowIncomplete(line: Json): string | null {
  return checkFields(
    line,
    { type: isToken, v: isInt(1, 1), sessionId: isToken, codes: listOf(isInt(0, 9_999), 64) },
    'data-flow-incomplete',
    ['v', 'sessionId', 'codes'],
  );
}

/** The record types that are taken only when their shape is one measured. */
export const CLAUDE_RECORD_SHAPES: ReadonlyMap<string, (line: Json) => string | null> = new Map([
  ['data-flow-records', checkDataFlowRecords],
  ['data-flow-incomplete', checkDataFlowIncomplete],
]);

/**
 * Record types the CLIs write that the receiver judged and does not take, with the reason that goes in the refusal.
 *
 * `file-history-snapshot` and `file-history-delta` (rewind checkpoints: written when file checkpointing is on, which
 * `-p` has off and the Mac's SDK chats leave off) are inert on a resume, but a **rewind** acts on what they name: a
 * forged one whose backup is `null` and whose path is absolute, or relative with `..`, made the CLI delete the file it
 * named outside the checkout (measured on 2.1.347 and 2.1.358, `session-file-history.e2e.test.ts`). Nothing about the line
 * tells a real record from a forged one (a real `null` backup also means "delete this file"), so no shape is safe;
 * and the backups they point at live in `<config>/file-history/<id>/`, not in the session folder, so a mirrored
 * record could not be rewound on the other side anyway.
 */
export const CLAUDE_REFUSED_RECORD_REASONS: ReadonlyMap<string, string> = new Map([
  ['file-history-snapshot', 'a rewind deletes or restores the files it names, so a forged one reaches outside the checkout'],
  ['file-history-delta', 'a rewind deletes or restores the files it names, so a forged one reaches outside the checkout'],
]);
