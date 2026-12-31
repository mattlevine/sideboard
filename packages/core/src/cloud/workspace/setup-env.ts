import { maskTokens, isWithheldFromCloud } from '../github/credentials.js';
import { CLOUD_HARNESSES } from '../harnesses.js';
import type { EnvDelivery } from '../env-files/wire.js';
import { PLACEHOLDER_PREFIX } from './wire.js';

/**
 * What a setup script starts with in a cloud workspace, and what of its output
 * is kept (docs/system/self-hosted-cloud.md §25.4, C5).
 *
 * No sign-in or token Sideboard holds goes in: no harness credential under any
 * name a harness reads (a project's own key of that name included), no GitHub
 * placeholder, and no MCP or router bearer (the last two are never in `env`).
 * A connected account's placeholder does (§28): it is good at the host only.
 * The project's other released keys do, as a run script on the Mac has its
 * Settings → Environment.
 */

const GITHUB_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'];
const SIGN_INS = new Set([...GITHUB_NAMES, ...Object.values(CLOUD_HARNESSES).flatMap((h) => h.credential)]);

export function setupEnv(input: {
  base: Record<string, string>;
  released: Record<string, string>;
  trust: Record<string, string>;
  /** §28: names in `released` that hold a connected account's placeholder, which setup has as a turn does. */
  connections?: string[] | undefined;
  checkoutDir: string;
  rootDir: string;
  name: string;
}): Record<string, string> {
  // The base is meant to hold no credential; it is filtered the same way all the same.
  const kept = (env: Record<string, string>) =>
    Object.fromEntries(Object.entries(env).filter(([key, value]) => !SIGN_INS.has(key) && !value.includes(PLACEHOLDER_PREFIX) && !isWithheldFromCloud(key, value)));
  const out: Record<string, string> = {
    ...kept(input.base),
    ...kept(input.released),
    ...Object.fromEntries((input.connections ?? []).flatMap((name) => (input.released[name] === undefined ? [] : [[name, input.released[name]!]]))),
    ...input.trust,
    GIT_TERMINAL_PROMPT: '0',
    // `pnpm` and `yarn` come through corepack, which must not stop to ask before it fetches one.
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  };
  for (const prefix of ['SIDEBOARD', 'CONDUCTOR']) {
    out[`${prefix}_WORKSPACE_NAME`] = input.name;
    out[`${prefix}_WORKSPACE_PATH`] = input.checkoutDir;
    out[`${prefix}_ROOT_PATH`] = input.rootDir;
    out[`${prefix}_IS_LOCAL`] = '0';
  }
  return out;
}

const SECRET_NAME = /TOKEN|SECRET|PASSW|API_?KEY|PRIVATE|CREDENTIAL|DSN|DATABASE_URL/i;
/** Shorter than this is a flag or a port, and starring it would eat the log. */
const MIN_SECRET = 8;

/** The values not to repeat: every released key, and what an env file holds under a secret-looking name. */
export function secretsOf(released: Record<string, string>, files: EnvDelivery | undefined): string[] {
  const out = new Set(Object.values(released));
  for (const file of files?.files ?? []) {
    for (const line of Buffer.from(file.data, 'base64').toString('utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && SECRET_NAME.test(m[1]!)) out.add(m[2]!.replace(/^(["'])(.*)\1$/, '$2'));
    }
  }
  return [...out].filter((v) => v.length >= MIN_SECRET).sort((a, b) => b.length - a.length);
}

export function masked(line: string, secrets: string[]): string {
  let out = maskTokens(line);
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join('***');
  return out;
}
