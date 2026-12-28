import { GLOBAL_WORKSPACE_ID } from '../../store/orchestrator-thread.js';
import type { CreateSpec, WorkspacePoolManager } from './host-pool.js';
import type { WorkspaceRow } from './machine-registry.js';
import { withProject, type CreateResult } from './pool-create.js';

/** What a device's create asks for: a project's workspace, or a chat with a kind of its own. */
export function createAsked(pool: WorkspacePoolManager, opId: string, asked: CreateSpec): Promise<CreateResult> {
  if (asked?.kind === undefined) return pool.create(opId, withProject(pool, asked));
  const chat = orchestrationCreate(asked);
  return 'refused' in chat ? Promise.resolve({ state: 'refused', outcome: { reason: chat.refused } }) : pool.create(opId, chat.spec);
}

/**
 * A create for an orchestration chat (docs/system/self-hosted-cloud.md §26.6): a machine with no
 * repository. The device says only what the person chooses; the project, repository and branch are
 * set here, so it cannot ask for one project's keys under this kind.
 */
function orchestrationCreate(spec: CreateSpec): { spec: CreateSpec } | { refused: string } {
  if (spec.kind !== 'orchestration') return { refused: 'Your cloud host cannot create that. Update your cloud from your Mac, then try again.' };
  // The only harness whose own shell and file tools can be taken away (claude --tools).
  if (spec.harness !== 'claude') return { refused: 'In your cloud an orchestration chat runs on Claude only. Choose Claude, or start it when your Mac is on.' };
  const { title, size, autonomy, askedBy } = spec;
  return {
    spec: {
      kind: 'orchestration',
      project: GLOBAL_WORKSPACE_ID,
      repo: '',
      branch: '',
      harness: 'claude',
      title: typeof title === 'string' && title ? title : 'Orchestration',
      ...(size ? { size } : {}),
      ...(autonomy ? { autonomy } : {}),
      ...(askedBy ? { askedBy } : {}),
    },
  };
}

/** By machine, the kinds its image said it runs at its `hello`. */
export class MachineKinds {
  private readonly said = new Map<string, unknown[]>();

  hello(machineId: string, features: unknown): void {
    this.said.set(machineId, Array.isArray(features) ? features : []);
  }

  gone(machineId: string): void {
    this.said.delete(machineId);
  }

  /** Why a launch is refused (§26.6): only an image that knows the kind starts it with no shell and no file tools. */
  refusal(row: WorkspaceRow, machineId: string, harness: string): string | null {
    if (!row.kind || (harness !== 'setup' && this.said.get(machineId)?.includes(row.kind))) return null;
    return 'this workspace’s image is older than your cloud host; update your cloud from your Mac';
  }
}
