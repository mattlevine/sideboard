/**
 * Subscription sign-ins (docs/system/self-hosted-cloud.md §22, slices SL2 and
 * SL3): one per service, held by the cloud host and released to each launch.
 * What the host, the workspace, the Mac and the phone share. No Node APIs.
 */

export const SIGN_IN_SERVICES = ['claude', 'codex'] as const;
/** Named after the harness that runs on it. */
export type SignInService = (typeof SIGN_IN_SERVICES)[number];

export const SIGN_IN_LABELS: Record<SignInService, string> = { claude: 'Claude', codex: 'ChatGPT' };

/** The one vault item of a service's sign-in; only the host writes it. */
export const signInItemId = (service: SignInService): string => `signin:${service}`;

export function isSignInService(value: unknown): value is SignInService {
  return typeof value === 'string' && (SIGN_IN_SERVICES as readonly string[]).includes(value);
}

/** Where a launch carries Claude's sign-in. Nothing but the sign-in reaches a launch under this name. */
export const CLAUDE_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

/**
 * Where a launch carries Codex's `auth.json`, without its refresh token. The
 * workspace host takes it out of the environment and writes the file; no
 * harness is ever started with it.
 */
export const CODEX_AUTH_ENV = 'SIDEBOARD_CODEX_AUTH';

/** The name a service's sign-in has in a launch. */
export const SIGN_IN_ENV: Record<SignInService, string> = { claude: CLAUDE_TOKEN_ENV, codex: CODEX_AUTH_ENV };

/**
 * A pasted `claude setup-token`, or null. A terminal wraps the line, so white
 * space is dropped. An API key is refused: no key stands in for the
 * subscription (§22.8 D4).
 */
export function cleanClaudeToken(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 4000) return null;
  const token = raw.replace(/\s+/g, '');
  return /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,1000}$/.test(token) ? token : null;
}

export const NOT_A_CLAUDE_TOKEN = 'That is not a token from `claude setup-token` (it starts with sk-ant-oat). An API key does not work here.';

export type SignInState = 'none' | 'signed-in' | 'rejected';
/** What a device may know of a sign-in. Never the credential. `version` is when it was added, in ms. */
export type CloudSignInView = { service: SignInService; state: SignInState; version: number | null };

/** `device`: the host started a device-code sign-in and waits for the person to enter the code. */
export type SignInNeed = 'missing' | 'rejected' | 'device';
/** Needs you: the cloud host asks the person to sign in. `url` and `code` only for `device`. */
export type CloudSignInAsk = { askId: string; service: SignInService; reason: SignInNeed; title: string; detail: string; url?: string; code?: string };

export const signInAskId = (service: SignInService): string => `signin-${service}`;
export const DEVICE_SIGN_IN_ASK = 'signin-codex-device';

/** OpenAI's page for a device code. A card never links anywhere else. */
export const isDeviceSignInUrl = (url: unknown): url is string => typeof url === 'string' && /^https:\/\/auth\.openai\.com\/[\w./-]*$/.test(url);
export const isDeviceSignInCode = (code: unknown): code is string => typeof code === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4,8}$/.test(code);

export function signInText(service: SignInService, reason: SignInNeed): { title: string; detail: string } {
  const label = SIGN_IN_LABELS[service];
  if (reason === 'device') return { title: `Enter the code to sign your cloud in to ${label}`, detail: 'Open OpenAI’s page, sign in and enter this code. Only do this if you just asked for a code.' };
  return reason === 'missing'
    ? { title: `Sign in to ${label} for your cloud`, detail: `A cloud turn did not start: your cloud host has no ${label} sign-in. Add it in Settings → Cloud on your Mac, then send again.` }
    : { title: `Sign in to ${label} again`, detail: `${label} rejected your cloud sign-in. Add a new one in Settings → Cloud on your Mac, then send again.` };
}

/** Why a launch was refused, as the chat shows it. */
export function signInRefusal(service: SignInService, reason: 'missing' | 'rejected'): string {
  const label = SIGN_IN_LABELS[service];
  const what = reason === 'missing' ? `no ${label} sign-in on your cloud host` : `${label} rejected the sign-in on your cloud host`;
  return `${what}. Add one in Settings → Cloud on your Mac, then send again.`;
}
