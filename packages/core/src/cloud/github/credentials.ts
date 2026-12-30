import { joinLines, splitLines } from '../env-files/shapes.js';
import { isGithubHost } from '../workspace/wire.js';

/**
 * What counts as a GitHub credential (docs/system/self-hosted-cloud.md §2.5,
 * S4): none of the person's reaches a workspace. Known names are withheld
 * whatever they hold, and any other value holding a GitHub token is withheld
 * too (a `.netrc`, a remote URL, a registry token that is really a PAT).
 */

const TOKEN_NAME = /^(GH|GITHUB)(_[A-Z0-9]+)*_(TOKEN|PAT)$|^(GH|GITHUB)_PAT(_[A-Z0-9]+)*$/;
/** GitHub's prefixed token formats: classic and fine-grained PATs, OAuth, user, installation and refresh tokens. */
const TOKEN_VALUE = /gh[pousr]_[A-Za-z0-9_.-]{16,}|github_pat_[A-Za-z0-9_]{20,}/;

/**
 * A name that holds a provider word and a token word as whole `_` parts, in any
 * order: `MY_FLY_TOKEN`, `FLY_API_TOKEN_STAGING`, `FLY_API_KEY`, `MY_GITHUB_TOKEN`. Whole parts, so
 * `FLYWAY_TOKEN`, `FLY_REGION`, `SPRITE_NAME` and `GITHUB_PATH` are not caught.
 */
function namesProviderToken(name: string, providers: string[], tokenWords: string[]): boolean {
  const parts = name.toUpperCase().split('_');
  const has = (word: string) => parts.includes(word);
  return providers.some(has) && (tokenWords.some(has) || parts.some((p, i) => p === 'API' && parts[i + 1] === 'KEY'));
}

export const carriesGithubToken = (text: string): boolean => TOKEN_VALUE.test(text);

export function isGithubCredential(name: string, value: string): boolean {
  return TOKEN_NAME.test(name.toUpperCase()) || namesProviderToken(name, ['GH', 'GITHUB'], ['TOKEN', 'PAT']) || carriesGithubToken(value);
}

/**
 * Fly and Sprites tokens. A token for the stack's org reaches the cloud host,
 * its stored keys and the other workspaces, so none of the person's goes to a
 * workspace. Sprites tokens are Fly macaroons (`fm2_…`, sent as `FlyV1 fm2_…`),
 * so one shape covers both; `fo1_` is Fly's older personal token.
 */
const FLY_NAME = /^(SIDEBOARD_CLOUD_)?(FLY|SPRITES?)(_[A-Z0-9]+)*_TOKEN$/;
/** A real macaroon is hundreds of characters: the minimum keeps `fm2_config` or `FlyV1 compatible` in prose. */
const FLY_VALUE = /\bFlyV1\s+[A-Za-z0-9_+/=.,-]{20,}|\bfm\d[a-z]?_[A-Za-z0-9_+/=.-]{20,}|\bfo1_[A-Za-z0-9_+/=.-]{20,}/;

export const carriesFlyToken = (text: string): boolean => FLY_VALUE.test(text);

const GITHUB_ALL = new RegExp(TOKEN_VALUE.source, 'g');
/**
 * Where a token may start: not right after a letter or digit, so `info1_…` and
 * `confm2_…` stay as they are. Unless that character ends something that is not
 * part of a word: a terminal colour code (raw, or written as `\u001b[32m`), a
 * `%20`, or a JSON escape (`\n`, `\u003d`).
 */
const FLY_START = /(?:(?<![A-Za-z0-9])|(?<=(?:\x1b|\\u001[bB]|\\x1[bB]|\\033|\\e)\[[0-9;?]*[A-Za-z])|(?<=%(?:25)*[0-9A-Fa-f]{2})|(?<=\\(?:[bfnrt]|u[0-9A-Fa-f]{4})))/.source;
/** As `FLY_VALUE`, with that start. `%` is taken too, so an encoded `/` or `=` does not end the stars. */
const FLY_ALL = new RegExp(`${FLY_START}(?:FlyV1\\s+[A-Za-z0-9_+/=.,%-]{20,}|(?:fm\\d[a-z]?|fo1)_[A-Za-z0-9_+/=.%-]{20,})`, 'g');

/**
 * Every GitHub, Fly or Sprites token in `text`, starred out. As long as
 * before, so byte offsets in a session file stay where they were (§25.7, F12:
 * what the mirror sends of chats and sessions is masked).
 */
export function maskTokens(text: string): string {
  const stars = (found: string) => found.replace(/\S/g, '*');
  return text.replace(GITHUB_ALL, stars).replace(FLY_ALL, stars);
}

/** As `maskTokens`, and every one of `tokens` too: connected tokens have no shape of their own to look for (§28). */
export function maskSecrets(text: string, tokens: readonly string[]): string {
  return tokens.reduce((out, token) => (token ? out.split(token).join('*'.repeat(token.length)) : out), maskTokens(text));
}

export function isFlyCredential(name: string, value: string): boolean {
  return FLY_NAME.test(name.toUpperCase()) || namesProviderToken(name, ['FLY', 'SPRITE', 'SPRITES'], ['TOKEN']) || carriesFlyToken(value);
}

/** A key that never goes to the cloud, by its name or by the token its value holds: GitHub, Fly or Sprites. */
export function isWithheldFromCloud(name: string, value: string): boolean {
  return isGithubCredential(name, value) || isFlyCredential(name, value);
}

export const GITHUB_CREDENTIAL_REASON = 'a GitHub token is never sent to the cloud: the cloud host’s GitHub App makes its own (Settings → Cloud)';
export const WITHHELD_CREDENTIAL_REASON = 'GitHub, Fly and Sprites tokens are never sent to the cloud: the cloud host’s GitHub App reaches GitHub, and a Fly or Sprites token would reach the cloud host itself';

/**
 * A remote MCP server that acts on GitHub with the person's own credential
 * would reach every repo, and merge without asking: the cloud does not use it
 * (agents use `git` and `gh` through the host's proxy instead).
 */
type McpCarried = { url: string; headers?: Record<string, string>; grant?: { accessToken: string; refreshToken?: string } };
/** Everything of a server that would be sent: its URL, header values and the cloud's own sign-in. */
const carried = (v: McpCarried): string[] => [v.url, ...Object.values(v.headers ?? {}), v.grant?.accessToken ?? '', v.grant?.refreshToken ?? ''];

export function githubMcpReason(value: McpCarried): string | null {
  let host = '';
  try {
    host = new URL(value.url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const github = isGithubHost(host) || carried(value).some(carriesGithubToken);
  return github ? 'it acts on GitHub with your own sign-in, which the cloud does not use: agents reach GitHub through your GitHub App' : null;
}

/**
 * A Fly or Sprites token in a remote MCP server's URL, headers or sign-in: the server
 * would be reached with a token for the stack's own org, so it is not taken to the cloud.
 */
export function flyMcpReason(value: McpCarried): string | null {
  return carried(value).some(carriesFlyToken) ? 'it carries a Fly or Sprites token, which never goes to the cloud' : null;
}

/** Why a remote MCP server stays out of the cloud for what it carries: a GitHub, Fly or Sprites token. */
export const withheldMcpReason = (value: McpCarried): string | null => githubMcpReason(value) ?? flyMcpReason(value);

/** Every launch gets its placeholder under the names `gh`, git's helper and most tools read. */
const LAUNCH_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'];

/**
 * Put the GitHub placeholder in a launch's env (§2.5, S4). It is no credential
 * anywhere but at this host's proxy, so it needs no taint of its own. Returns
 * the names of the person's keys this launch got something for: a withheld
 * GitHub token's own name is one of them, filled by the placeholder.
 */
export function addGithubPlaceholder(env: Record<string, string>, withheld: string[], placeholder: string | null): string[] {
  const names = [...Object.keys(env), ...withheld.filter((n) => LAUNCH_NAMES.includes(n))];
  if (placeholder) for (const name of LAUNCH_NAMES) env[name] = placeholder;
  return names;
}

/** What the approval says about keys left out: their names, never a value. */
export function leftOutNote(names: string[]): string {
  return names.length ? ` Left out, because GitHub, Fly and Sprites tokens never go to the cloud: ${[...new Set(names)].join(', ')}.` : '';
}

/** One entry of an env file: a line, or the lines of a quoted value that runs on. */
export type EnvEntry = { start: number; end: number; name: string | null; value: string; bare: string };

/** `export`, `declare -x` and the other words a shell puts before an assignment. */
const DECLARE = String.raw`(?:(?:export|declare|typeset|local|readonly)\s+(?:-[A-Za-z]+\s+)*)?`;
/** Besides `KEY=value`: `export KEY=value`, a compose list item and `KEY: value` or `"KEY": "value"`. */
const ENTRY = new RegExp(String.raw`^\s*(?:-\s+)?${DECLARE}["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?\s*[=:]\s*(.*)$`);
/** A later assignment on the same line: `A=1 B=2`, `A=1; export B=2`. */
const MORE = new RegExp(String.raw`(?:;|&&|\s)\s*${DECLARE}([A-Za-z_][A-Za-z0-9_]*)=`, 'g');

/** Every name a line gives a value to. */
export function assignments(line: string): { name: string; value: string }[] {
  const first = ENTRY.exec(line);
  const more = [...line.matchAll(MORE)].map((m) => ({ name: m[1]!, value: line.slice(m.index + m[0].length) }));
  return first ? [{ name: first[1]!, value: first[2]! }, ...more] : more;
}

/** The entries of an env file's lines. A byte-order mark (as UTF-8 or latin1 read it) is not part of the first name. */
export function envEntries(lines: string[]): EnvEntry[] {
  const out: EnvEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    let bare = lines[i]!.replace(/\r$/, '');
    if (i === 0) bare = bare.replace(/^(?:\uFEFF|\u00ef\u00bb\u00bf)/, '');
    const m = ENTRY.exec(bare);
    let end = i;
    let value = m ? m[2]! : bare;
    // A quoted value whose closing quote is on a later line takes those lines too. One never closed is a single
    // line: it must not hide the names on the lines after it.
    const quote = /^["']/.exec(value)?.[0];
    if (m && quote && !closes(value, quote)) {
      let joined = value;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!.replace(/\r$/, '');
        joined += `\n${next}`;
        if (closes(next, quote, false)) {
          value = joined;
          end = j;
          break;
        }
      }
    }
    out.push({ start: i, end, name: m ? m[1]! : null, value, bare });
    i = end;
  }
  return out;
}

/**
 * A `.env` file for the cloud: each entry that names a GitHub, Fly or Sprites
 * token, or holds one anywhere in its value (a URL, a `.netrc` line), is
 * dropped and the rest is kept as it was, line endings included. `left` is
 * names only: the key, or `line N` for a line with no key (§25.5).
 */
export function withholdFromEnvFile(text: string): { text: string; left: string[] } {
  const { lines, before } = splitLines(text);
  const left: string[] = [];
  const kept: number[] = [];
  for (const e of envEntries(lines)) {
    const own = e.name !== null ? isWithheldFromCloud(e.name, e.value) : carriesGithubToken(e.bare) || carriesFlyToken(e.bare);
    const others = lines.slice(e.start, e.end + 1).flatMap((l) => assignments(l.replace(/[\r\0]/g, ''))).filter((a) => isWithheldFromCloud(a.name, a.value));
    if (own || others.length) left.push(...(own ? [e.name ?? `line ${e.start + 1}`] : others.map((a) => a.name)));
    else for (let i = e.start; i <= e.end; i++) kept.push(i);
  }
  return { text: joinLines(lines, before, kept), left: [...new Set(left)] };
}

/** Does `text` hold the closing `quote` of a value (after the opening one, when `opened`)? A `\"` does not close. */
function closes(text: string, quote: string, opened = true): boolean {
  for (let k = opened ? 1 : 0; k < text.length; k++) {
    if (text[k] === '\\' && quote === '"') k++;
    else if (text[k] === quote) return true;
  }
  return false;
}
