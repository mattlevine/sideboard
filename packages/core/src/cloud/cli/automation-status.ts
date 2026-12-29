/**
 * Why `sideboard cloud status` says cloud automations are or are not there. A
 * host that was not given what they need shows the apps nothing about them, so
 * this is where the reason is said.
 */
import type { StackConfig } from '../stack-config.js';

/** What the last `deploy --workspaces` recorded about automations: `why` when they were left out. */
export type AutomationDeployNote = { release: string; why?: string };

export type AutomationStatus = { setUp: boolean; why: string | null };

const no = (why: string): AutomationStatus => ({ setUp: false, why });
const AGAIN = 'Run sideboard cloud deploy --workspaces.';

export function automationStatus(
  config: StackConfig,
  sprites: { root?: string; lockedAt?: number; automations?: AutomationDeployNote } | undefined,
  hostRelease: string | null,
): AutomationStatus {
  if (config.workspaces.provider !== 'sprites') return no('They need cloud workspaces on Fly Sprites, and this stack uses Fly Machines.');
  if (sprites?.lockedAt) return no('This cloud is locked.');
  if (!sprites?.root) return no(`Cloud workspaces are not deployed. ${AGAIN}`);
  const note = sprites.automations;
  if (!note) return no('This cloud was last deployed by a release without them. Run sideboard cloud upgrade.');
  if (note.why) return no(`The last deploy could not set them up: ${note.why.replace(/\.?$/, '.')} ${AGAIN}`);
  if (hostRelease && note.release !== hostRelease) return no(`They were set up for ${note.release} and the cloud host runs ${hostRelease}. Run sideboard cloud upgrade.`);
  return { setUp: true, why: null };
}
