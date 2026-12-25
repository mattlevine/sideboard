import { isWithheldFromCloud } from '../github/credentials.js';
import type { LaunchEnvRequest } from '../workspace/wire.js';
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
 * credential (S4), and in preview only those confirmed as cloud-only on S2b's approval sheet (§2.5 condition 1).
 */
export function releasableItems(items: VaultItem[], row: WorkspaceRow, owner: string | null, revoked: ReadonlySet<string>, preview: boolean): { env: Record<string, string>; withheld: string[] } {
  const own = items.filter((i) => i.project === row.project || i.project === '');
  const candidates = own.filter((i) => (i.kind === 'env' || i.kind === 'cli' || (i.kind === 'harness' && i.harness !== undefined && i.harness === owner)) && !revoked.has(`${i.id}@${i.version}`));
  const ok = (i: VaultItem) => !isWithheldFromCloud(i.name, i.value) && (!preview || (i.cloudOnly && i.cloudOnlyConfirmed === true));
  const env: Record<string, string> = {};
  for (const item of candidates) if (ok(item) && ENV_NAME.test(item.name)) env[item.name] = item.value;
  return { env, withheld: candidates.filter((i) => !ok(i)).map((i) => i.name) };
}
