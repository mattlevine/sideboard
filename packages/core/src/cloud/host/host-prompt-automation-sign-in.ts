/**
 * A firing needs its agent's sign-in on the cloud host
 * (docs/system/cloud-automations-prompts.md).
 */
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { SIGN_IN_LABELS, isSignInService } from '../sign-in.js';
import type { CloudHost } from './cloud-host.js';
import { askForSignIn, signInViews, usableSignIn } from './host-sign-in.js';

/** Throws where there is none to use. `tell`: the person is asked for one; a trial run only says why it failed. */
export function requireSignIn(host: CloudHost, spec: PromptAutomationSpec, tell: boolean): void {
  const service = spec.agent;
  if (!isSignInService(service)) return;
  const items = host.store.vault().items;
  const revoked = new Set(host.state.revoked);
  if (usableSignIn(items, service, revoked)) return;
  const rejected = signInViews(items, revoked).some((v) => v.service === service && v.state === 'rejected');
  if (tell) askForSignIn(host, service, rejected ? 'rejected' : 'missing');
  throw new Error(`sign in to ${SIGN_IN_LABELS[service]} for your cloud (Settings → Cloud)`);
}
