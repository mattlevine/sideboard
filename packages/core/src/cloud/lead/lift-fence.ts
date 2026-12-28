import { updateFence } from './fence-file.js';
import type { MacLeadDeps } from './mac-lead-types.js';

/**
 * This Mac leads a checkout again: its fence comes down. A return whose answer
 * was lost is finished first, since until then a chat stopped there does not
 * read as stopped here. So the fence stays meanwhile, also when finishing fails
 * and is tried at the next beat. True when it came down now.
 */
export function liftFence(deps: MacLeadDeps, key: string, path: string, stillMac: () => boolean): boolean {
  const lift = () => void updateFence((file) => void delete file.workspaces[key], deps.dir());
  const settling = deps.handback?.settle(path);
  if (!settling) {
    lift();
    return true;
  }
  void settling.then(
    () => {
      // The cloud may have taken it again meanwhile.
      if (!stillMac()) return;
      lift();
      deps.turns.adopt();
      deps.changed?.();
    },
    () => undefined,
  );
  return false;
}
