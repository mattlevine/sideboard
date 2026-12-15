import { GLOBAL_WORKSPACE_ID } from './global-workspace';

/**
 * What a "New …" entry point asked for.
 * - `quick`: the create-workspace dialog.
 * - `orchestration`: a request to the Lead (board New orchestration, and every
 *   other caller). Opens the Lead's chat, not a dialog.
 * - `orchestrator`: the sidebar Orchestration header +. Opens the
 *   create-orchestrator dialog, which makes a top-level orchestrator.
 */
export type CreateRequestMode = 'quick' | 'orchestration' | 'orchestrator';

export interface CreateState {
  repoPath: string | null;
  mode: 'quick' | 'orchestration';
  /** Create a top-level orchestrator instead of sending the goal to the Lead. */
  newOrchestrator?: boolean;
  /** Home “Add to Board”: open the issue/PR picker and stay on the Kanban. */
  openPicker?: boolean;
  stayOnBoard?: boolean;
}

export type CreateRoute = { to: 'lead' } | { to: 'dialog'; state: CreateState };

export function routeCreateRequest(
  forRepo: string | undefined,
  mode: CreateRequestMode = 'quick',
  extras?: Pick<CreateState, 'openPicker' | 'stayOnBoard'>,
): CreateRoute {
  if (mode === 'orchestration') return { to: 'lead' };
  if (mode === 'orchestrator') {
    return { to: 'dialog', state: { repoPath: null, mode: 'orchestration', newOrchestrator: true } };
  }
  const repoPath = forRepo && forRepo !== GLOBAL_WORKSPACE_ID ? forRepo : null;
  return { to: 'dialog', state: { repoPath, mode, ...extras } };
}
