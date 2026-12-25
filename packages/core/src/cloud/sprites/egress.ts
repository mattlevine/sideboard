import type { NetworkRule } from './sprites-api.js';

/**
 * A workspace Sprite's network policy, the outer layer of egress
 * (docs/system/self-hosted-cloud.md §21.5): enforced on the host, where
 * nothing in the VM can change it (the guest gets 403 `network_policy_read_only`).
 *
 * One rule, `allow *`: the public web is open. Which addresses may be reached
 * is decided by the egress proxy and nftables in the VM, not here.
 *
 * - It is a rule, not an empty policy: a Sprite with no network policy has no
 *   egress proxy and no CA (measured), and the workspace is set up for both.
 * - **Not measured on a real Sprite:** `allow *` itself, and whether the
 *   platform's proxy, which resolves names again, can be led to a private
 *   address after our proxy's check.
 * - The per-uid split (which uid may use any of this) is the inner layer
 *   (workspace/sprites-firewall.ts).
 */
export function workspacePolicy(): NetworkRule[] {
  return [{ action: 'allow', domain: '*' }];
}
