/**
 * Whether a file's contents hold a key. The rule on names (secret-paths.ts) is
 * all the parsers on every side can ask; the Mac also has the bytes, and the
 * keys it has stored, so a key in a file with an ordinary name is refused here.
 * It knows the common shapes, not every key there is.
 */

const SHAPES: Array<[RegExp, string]> = [
  [/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/, 'a private key'],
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
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:(?![$<{*%])[^\s:/@'"`]{4,}@[A-Za-z0-9.-]+/i, 'a password in an address'],
  [/\bbearer\s+[A-Za-z0-9._~+/-]{24,}=*/i, 'a bearer token'],
];

/** `API_KEY = "…"` and its spellings, with a value that is long and mixed enough to be one. */
const ASSIGNED = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*(["'])([^"'\s]{16,})\1/gi;

const mixed = (value: string) => /\d/.test(value) && /[A-Za-z]/.test(value) && new Set(value).size >= 10 && !/^(\$|<|\{|%|https?:|\/|~)/.test(value);

/**
 * What in `bytes` looks like a key, in words; null when nothing does. `known`
 * are values this Mac holds as keys: any of them, whatever its shape.
 */
export function secretContentProblem(bytes: Uint8Array, known: readonly string[] = []): string | null {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // UTF-16 text reads as keys once its zero bytes are gone.
  const text = buffer.toString('latin1').replace(/\u0000/g, '');
  if (known.some((value) => value.length >= 8 && text.includes(Buffer.from(value, 'utf8').toString('latin1')))) return 'a key stored on this Mac';
  for (const [shape, what] of SHAPES) if (shape.test(text)) return what;
  for (const match of text.matchAll(ASSIGNED)) if (mixed(match[2]!)) return 'a password or token';
  return null;
}

/** A command line with anything that reads as a key taken out, for the model that proposes. */
export function withoutKeys(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const value of known) if (value.length >= 8) out = out.split(value).join('[key]');
  for (const [shape] of SHAPES) out = out.replace(new RegExp(shape.source, `${shape.flags}g`), '[key]');
  return out.replace(ASSIGNED, (all, _quote, value: string) => (mixed(value) ? all.replace(value, '[key]') : all));
}
