import { pairingCode } from './keys.js';
import { macCloudDir, readMacCloudState } from './mac-state.js';
import { readStackConfig } from './stack-config.js';
import { recordedConnectors } from './cli/sprites-connectors.js';

/** Settings → Cloud (read-only): the stack, as stack.toml and state.json describe it. Never a secret. */
export type CloudStackView = {
  name: string;
  release: string;
  org: string;
  region: string;
  hostSize: string;
  image: string | null;
  code: string | null;
  approved: boolean;
  ownerSecret: 'set' | 'consumed' | 'none';
  secretsInCloud: number;
  limits: { maxRunning: number; maxMachines: number; maxMachineHours: number };
  /** Where workspaces run, and on Sprites the dollar caps (§21.9): the stack's monthly budget and each workspace's spend limit. */
  provider: 'sprites' | 'machines';
  sprites: { maxMonthlyCents: number; spendLimitCents: number } | null;
};

export function cloudStackView(dir = macCloudDir()): CloudStackView | null {
  const config = readStackConfig(dir, { teardown: true }); // a view never fails on a deploy-only setting (fourth review, 4)
  if (!config) return null;
  const state = readMacCloudState(dir);
  return {
    name: config.name,
    release: config.release,
    org: config.fly.org,
    region: config.fly.region,
    hostSize: config.host.size,
    image: typeof state.stack?.image === 'string' ? state.stack.image : null,
    code: state.execKey ? pairingCode(state.execKey) : null,
    approved: Boolean(state.ownerBound),
    ownerSecret: state.ownerSecretState ?? 'none',
    // Vault pushes, plus the keys a Sprites stack keeps as Connectors (§21.23), which are never in `pushed`.
    secretsInCloud: Object.keys((state.stack?.pushed ?? {}) as Record<string, unknown>).length + Object.values(recordedConnectors(dir)).reduce((n, list) => n + list.length, 0),
    limits: { maxRunning: config.limits.maxRunning, maxMachines: config.limits.maxMachines, maxMachineHours: config.limits.maxMachineHours },
    provider: config.workspaces.provider,
    sprites: config.workspaces.provider === 'sprites' ? { maxMonthlyCents: config.limits.maxMonthlyCents, spendLimitCents: config.sprites.spendLimitCents } : null,
  };
}
