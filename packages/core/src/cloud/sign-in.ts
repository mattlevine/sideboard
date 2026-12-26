/**
 * Subscription sign-ins (docs/system/self-hosted-cloud.md §22, slice SL2):
 * one per service, held by the cloud host and released to each launch. What
 * the host, the workspace, the Mac and the phone share. No Node APIs.
 */

export const SIGN_IN_SERVICES = ['claude'] as const;
export type SignInService = (typeof SIGN_IN_SERVICES)[number];

export const SIGN_IN_LABELS: Record<SignInService, string> = { claude: 'Claude' };

/** The one vault item of a service's sign-in; only the host writes it. */
export const signInItemId = (service: SignInService): string => `signin:${service}`;

export function isSignInService(value: unknown): value is SignInService {
  return typeof value === 'string' && (SIGN_IN_SERVICES as readonly string[]).includes(value);
}

/** Where a launch carries Claude's sign-in. Nothing but the sign-in reaches a launch under this name. */
export const CLAUDE_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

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

export type SignInNeed = 'missing' | 'rejected';
/** Needs you: the cloud host asks the person to sign in. */
export type CloudSignInAsk = { askId: string; service: SignInService; reason: SignInNeed; title: string; detail: string };

export const signInAskId = (service: SignInService): string => `signin-${service}`;

export function signInText(service: SignInService, reason: SignInNeed): { title: string; detail: string } {
  const label = SIGN_IN_LABELS[service];
  return reason === 'missing'
    ? { title: `Sign in to ${label} for your cloud`, detail: `A cloud turn did not start: your cloud host has no ${label} sign-in. Add it in Settings → Cloud on your Mac, then send again.` }
    : { title: `Sign in to ${label} again`, detail: `${label} rejected your cloud sign-in. Add a new one in Settings → Cloud on your Mac, then send again.` };
}

/** Why a launch was refused, as the chat shows it. */
export function signInRefusal(service: SignInService, reason: SignInNeed): string {
  const label = SIGN_IN_LABELS[service];
  const what = reason === 'missing' ? `no ${label} sign-in on your cloud host` : `${label} rejected the sign-in on your cloud host`;
  return `${what}. Add one in Settings → Cloud on your Mac, then send again.`;
}
