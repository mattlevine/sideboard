import { isIP } from 'node:net';
import type { EgressMode } from '../workspace/egress-policy.js';
import type { NetworkRule } from './sprites-api.js';

/**
 * A workspace Sprite's network policy, the outer layer of egress
 * (docs/system/self-hosted-cloud.md §21.5): enforced on the host, where
 * nothing in the VM can change it (the guest gets 403 `network_policy_read_only`).
 *
 * - `full` (the default): one rule, `allow *`. It is a rule set, not an empty
 *   policy, so the platform's proxy, DNS and CA stay as with a list. Which
 *   addresses are public is decided by the egress proxy and nftables in the VM.
 * - `allowlist`: the project's list (§2.5's defaults plus `egress_allow`) as
 *   domain rules, then `deny *`. The cloud host is not on it: a workspace reaches the
 *   host through the stack's service grant, which the policy does not govern
 *   (measured under deny-all, §21.24).
 * - **No address rules.** They let raw TCP out uninspected to a public
 *   address; the platform refuses private ones anyway (400
 *   `invalid_policy_address`). An IP literal in an allowlist is refused here.
 * - Names under `.internal` never reach the platform: the egress proxy routes
 *   `mcp.sideboard.internal` to the host over the pinned TLS itself.
 *
 * The per-uid split (which uid may use any of this) is the inner layer
 * (workspace/sprites-firewall.ts).
 */

const NAME = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function workspacePolicy(allow: string[], mode: EgressMode = 'allowlist'): NetworkRule[] {
  if (mode === 'full') return [{ action: 'allow', domain: '*' }];
  const names = new Set<string>();
  for (const raw of allow) {
    const h = raw.trim().toLowerCase();
    if (!h || h.endsWith('.internal')) continue;
    if (isIP(h.replace(/^\[|\]$/g, ''))) throw new Error(`egress: ${h} is an address; only names may be allowed`);
    if (!NAME.test(h)) throw new Error(`egress: ${JSON.stringify(raw)} is not a host name`);
    names.add(h);
  }
  return [...[...names].sort().map((domain): NetworkRule => ({ action: 'allow', domain })), { action: 'deny', domain: '*' }];
}
