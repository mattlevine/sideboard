import type { NetworkRule } from './sprites-api.js';

/**
 * A workspace Sprite's network policy, the outer layer of egress
 * (docs/system/self-hosted-cloud.md §21.5): enforced on the host, where
 * nothing in the VM can change it (the guest gets 403 `network_policy_read_only`).
 *
 * One rule, `allow *`: the public web is open. Which addresses may be reached
 * is decided by the egress proxy and nftables in the VM, not here. A sealed
 * prompt run's Sprite is the exception: `only` its names, then `deny *`, so the
 * same list holds outside the VM too. **Not measured on a real Sprite**,
 * including whether the link to the cloud host works under it.
 *
 * - It is a rule, not an empty policy: a Sprite with no network policy has no
 *   egress proxy and no CA (measured), and the workspace is set up for both.
 * - **Not measured on a real Sprite:** `allow *` itself, and whether the
 *   platform's proxy, which resolves names again, can be led to a private
 *   address after our proxy's check.
 * - The per-uid split (which uid may use any of this) is the inner layer
 *   (workspace/sprites-firewall.ts).
 */
export function workspacePolicy(only?: readonly string[]): NetworkRule[] {
  if (!only) return [{ action: 'allow', domain: '*' }];
  return [...only.map((domain) => ({ action: 'allow' as const, domain })), { action: 'deny', domain: '*' }];
}
