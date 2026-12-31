import { Handback, type HandbackDeps } from './handback.js';
import { Handoff, type HandoffDeps } from './handoff.js';
import { postAudit, type HostTarget } from './host-link.js';
import type { HostToWorkspace, WorkspaceBoot } from './wire.js';

/** Both directions of a workspace's work between it and the person's Mac (§25.3, F11). */
export type Handover = {
  in: Handoff;
  receive(msg: Extract<HostToWorkspace, { type: 'handoff' | 'handback' }>): void;
};

type Deps = HandoffDeps & Omit<HandbackDeps, 'taken' | 'noCheckout'> & { boot: Pick<WorkspaceBoot, 'kind' | 'promptAutomation'>; exportArgv?: string[] | undefined; target: HostTarget; machineToken: string };

export function handover(deps: Deps): Handover {
  const handoff = new Handoff({ ...deps, audit: (events) => void postAudit(deps.target, deps.machineToken, events).catch(() => undefined) });
  const handback = new Handback({ ...deps, argv: deps.exportArgv, noCheckout: deps.boot.kind === 'orchestration' || Boolean(deps.boot.promptAutomation), taken: () => handoff.taken() });
  return { in: handoff, receive: (msg) => (msg.type === 'handoff' ? handoff.receive(msg) : handback.receive(msg)) };
}
