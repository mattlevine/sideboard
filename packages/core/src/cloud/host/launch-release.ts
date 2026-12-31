import { GLOBAL_WORKSPACE_ID } from '../../store/orchestrator-thread.js';
import { CLOUD_KEY_FOR } from '../automation/grant.js';
import { isWithheldFromCloud } from '../github/credentials.js';
import { CLAUDE_TOKEN_ENV, CODEX_AUTH_ENV, isSignInService, SIGN_IN_ENV } from '../sign-in.js';
import { hasNoCheckout, type LaunchEnvRequest } from '../workspace/wire.js';
import { heldConnections, isRawConnectionCopy } from './connection-release.js';
import { launchValue, usableSignIn } from './host-sign-in.js';
import type { VaultItem } from './host-store.js';
import type { WorkspaceRow } from './machine-registry.js';

/**
 * What one launch may have from the vault (docs/system/self-hosted-cloud.md §2.5, §27.3 H0).
 */

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

/**
 * Whose launch this is: the workspace's own harness, from the host's row and never from what the
 * machine says, or null for the setup script's launch, which is no harness's and gets no credential
 * slot. A machine that asks as another harness is refused.
 */
export function slotOwnerOf(row: WorkspaceRow, req: LaunchEnvRequest): { owner: string | null } | { refused: string } {
  if (req.harness === 'setup') return { owner: null };
  if (row.harness && req.harness !== row.harness) return { refused: 'this workspace runs another harness' };
  return { owner: row.harness ?? null };
}

/**
 * The values one launch may have now: the project's (and shared) env, CLI keys and the credential slot of
 * `owner`'s harness (and no other's, nor any when the owner is unknown), not revoked, never a GitHub
 * credential (S4), and in preview only those confirmed as cloud-only on S2b's approval sheet (§2.5 condition 1). A prompt
 * automation's run, which nobody watches, gets only confirmed ones on any host, only the project keys its
 * approval names (`named`; none when unsaid), and never the Vercel or Supabase token (cloud-automations-prompts.md).
 * A Claude or Codex launch also gets the person's subscription sign-in (§22.3), which is the only thing released
 * under its name: a key of that name from anywhere else reaches no launch.
 * Nor is a raw copy of a connected Vercel or Supabase token, held or once held (`retired`, §28.3),
 * nor, in an automation's run, a key holding a token the host keeps for runs (`holdsRunToken`).
 */
export function releasableItems(items: VaultItem[], row: WorkspaceRow, owner: string | null, revoked: ReadonlySet<string>, preview: boolean, asked?: string, retired?: readonly string[], named: readonly string[] = [], holdsRunToken: (value: string) => boolean = () => false): { env: Record<string, string>; withheld: string[] } {
  // An orchestration chat (§26.6), and a prompt automation with no project, get the sign-in and nothing else: no project's keys, and not the shared ones.
  const own = hasNoCheckout(row.kind) || row.project === GLOBAL_WORKSPACE_ID ? [] : items.filter((i) => i.project === row.project || i.project === '');
  const candidates = own.filter((i) => (i.kind === 'env' || i.kind === 'cli' || (i.kind === 'harness' && i.harness !== undefined && i.harness === owner)) && !revoked.has(`${i.id}@${i.version}`));
  const confirmedOnly = preview || Boolean(row.promptAutomation);
  const proxied: string[] = row.promptAutomation ? Object.values(CLOUD_KEY_FOR) : [];
  const unnamed = (i: VaultItem) => Boolean(row.promptAutomation) && i.kind !== 'harness' && !named.includes(i.name);
  const held = heldConnections(items, revoked);
  const ok = (i: VaultItem) => !unnamed(i) && !isRawConnectionCopy(i, held, retired) && !holdsRunToken(i.value) && i.name !== CLAUDE_TOKEN_ENV && i.name !== CODEX_AUTH_ENV && !isWithheldFromCloud(i.name, i.value) && (!confirmedOnly || (i.cloudOnly && i.cloudOnlyConfirmed === true)) && !proxied.includes(i.name);
  const env: Record<string, string> = {};
  for (const item of candidates) if (ok(item) && ENV_NAME.test(item.name)) env[item.name] = item.value;
  // Every cloud workspace gets the sign-in (D5): also one whose row names no harness, asking as Claude.
  const service = owner ?? asked;
  const signIn = isSignInService(service) ? usableSignIn(items, service, revoked) : null;
  const carried = signIn && isSignInService(service) ? launchValue(service, signIn) : null;
  if (carried && isSignInService(service)) env[SIGN_IN_ENV[service]] = carried;
  return { env, withheld: candidates.filter((i) => !ok(i)).map((i) => i.name) };
}
