/**
 * Whether a file's contents hold a key. The rule on names (secret-paths.ts) is
 * all the parsers on every side can ask; the Mac also has the bytes, and the
 * keys it has stored, so a key in a file with an ordinary name is refused here.
 * It knows the common shapes, not every key there is.
 */

const SHAPES: Array<[RegExp, string]> = [
  [/-----BEGIN (?:[A-Z0-9 ]{1,40} )?PRIVATE KEY(?: BLOCK)?-----/, 'a private key'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS key'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})\b/, 'a GitHub token'],
  [/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{32,}/, 'an AI provider key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+/, 'a Slack webhook'],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/, 'a Stripe key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google key'],
  [/\b(?:sbp_[a-f0-9]{40}|sb_secret_[A-Za-z0-9_-]{20,})/, 'a Supabase key'],
  [/\b(?:npm_[A-Za-z0-9]{36}|vcp_[A-Za-z0-9]{24,}|fo1_[A-Za-z0-9_-]{30,}|FlyV1 fm2_)/, 'an access token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/, 'a signed token'],
  [/\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@'"`]{1,128}:(?![$<{*%])[^\s:/@'"`]{4,256}@[A-Za-z0-9.-]/i, 'a password in an address'],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{24,}=*/i, 'a bearer token'],
];

/** `API_KEY = "…"` and its spellings, with a value that is long and mixed enough to be one. */
const NAMED = '(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret)';
const ASSIGNED = new RegExp(`${NAMED}["']?[ \\t]{0,20}[:=][ \\t]{0,20}(["'])([^"'\\s]{8,512})\\1`, 'gi');
/** As settings files and shell write it, with no quotes. */
const BARE = new RegExp(`${NAMED}[ \\t]{0,20}[:=][ \\t]{0,20}([A-Za-z0-9+/=_.!@#%^&*-]{8,512})[ \\t\\r]{0,20}$`, 'gim');
/** Where an unquoted value is code, not a value. */
const CODE_NAME = /\.(py|pyw|[cm]?[jt]sx?)$/i;

const mixed = (value: string) => /\d/.test(value) && /[A-Za-z]/.test(value) && new Set(value).size >= 6 && !/^(\$|<|\{|%|https?:|\/|~)/.test(value);

/**
 * What in `bytes` looks like a key, in words; null when nothing does. `known`
 * are values this Mac holds as keys: any of them, whatever its shape.
 */
export function secretContentProblem(bytes: Uint8Array, known: readonly string[] = [], name = ''): string | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // UTF-16 text reads as keys once its zero bytes are gone.
  const text = buffer.toString('latin1').replace(/\u0000/g, '');
  if (known.some((value) => value.length >= 8 && text.includes(Buffer.from(value, 'utf8').toString('latin1')))) return 'a key stored on this Mac';
  for (const [shape, what] of SHAPES) if (shape.test(text)) return what;
  for (const match of text.matchAll(ASSIGNED)) if (mixed(match[2]!)) return 'a password or token';
  if (!CODE_NAME.test(name)) for (const match of text.matchAll(BARE)) if (mixed(match[1]!)) return 'a password or token';
  return null;
}

const KEY_FLAG = /^--?[\w-]*(?:token|key|secret|passw(?:or)?d|pwd|auth|bearer)[\w-]*$/i;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * Whether a command's arguments may hold a key: a known one, one given to an
 * option named for it, or a long mixed word that is no path or id. Said of a
 * command that would be kept and sent, so it errs towards yes.
 */
export function argumentsHoldKey(argv: readonly string[], known: readonly string[] = []): boolean {
  if (secretContentProblem(Buffer.from(argv.join(' ')), known, 'command')) return true;
  return argv.some((word, i) => {
    const value = word.startsWith('-') ? (word.includes('=') ? word.slice(word.indexOf('=') + 1) : '') : word;
    const named = KEY_FLAG.test(word.split('=')[0]!) ? value : KEY_FLAG.test(argv[i - 1] ?? '') && !word.startsWith('-') ? word : '';
    if (named.length >= 8 && mixed(named)) return true;
    return value.length >= 24 && /^[A-Za-z0-9+_=-]+$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && !UUID.test(value);
  });
}

/** A command line with anything that reads as a key taken out, for the model that proposes. */
export function withoutKeys(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const value of known) if (value.length >= 8) out = out.split(value).join('[key]');
  for (const [shape] of SHAPES) out = out.replace(new RegExp(shape.source, `${shape.flags}g`), '[key]');
  return out.replace(ASSIGNED, (all, _quote, value: string) => (mixed(value) ? all.replace(value, '[key]') : all));
}
