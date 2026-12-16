import { randomBytes } from 'node:crypto';
import { machineTokenHash } from '../host/launch-bearers.js';
import type { MachineRegistry, WorkspaceRow } from '../host/machine-registry.js';
import type { WorkspaceRouter } from '../host/router.js';
import type { SpritesHooks } from './sprites-workspaces.js';

/**
 * The cloud host's side of the per-boot pin (docs/system/self-hosted-cloud.md
 * §21.3, "Invalidation and resume"). A boot's key and token hash replace the
 * row's; any start, stop or destroy first forgets them (a token hash nobody
 * holds, no key), closes the control channel and ends the machine's launch
 * bearers. So a Sprite resumed from a suspend, or woken by anything but this
 * host, holds only credentials the router no longer accepts until the host
 * re-keys it.
 */
export function pinHooks(host: { machines: MachineRegistry; router: WorkspaceRouter; audit(event: string, data: Record<string, string | number | boolean | null>): void }): SpritesHooks {
  const rowOf = (sprite: string, workspaceId: string | null): WorkspaceRow | null => (workspaceId ? host.machines.byWorkspace(workspaceId) : null) ?? host.machines.byMachine(sprite);
  return {
    onBoot(sprite, workspaceId, pin) {
      const row = rowOf(sprite, workspaceId);
      if (!row) {
        host.audit('boot-unpinned', { sprite, reason: 'no workspace row' });
        return;
      }
      host.machines.update(row.workspaceId, { tokenHash: pin.tokenHash, bootKey: pin.bootKey });
      host.audit('boot-pinned', { workspace: row.workspaceId, sprite, boot: pin.boot });
    },
    onInvalidate(sprite, workspaceId, reason) {
      const row = rowOf(sprite, workspaceId);
      if (row) host.machines.update(row.workspaceId, { tokenHash: machineTokenHash(`dead_${randomBytes(16).toString('hex')}`), bootKey: null });
      host.router.control(sprite)?.close(`sprite ${reason}`);
      host.router.bearers.endMachine(sprite, `sprite ${reason}`);
      if (row) host.audit('boot-forgotten', { workspace: row.workspaceId, sprite, reason });
    },
  };
}
