import { describe, expect, it } from 'vitest';
import { routeCreateRequest } from './create-route';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';

describe('routeCreateRequest', () => {
  it('sends New orchestration (the board button, and every other caller) to the Lead', () => {
    expect(routeCreateRequest(undefined, 'orchestration')).toEqual({ to: 'lead' });
    expect(routeCreateRequest('/repo', 'orchestration')).toEqual({ to: 'lead' });
  });

  it('opens the create-orchestrator dialog from the sidebar Orchestration +', () => {
    expect(routeCreateRequest(undefined, 'orchestrator')).toEqual({
      to: 'dialog',
      state: { repoPath: null, mode: 'orchestration', newOrchestrator: true },
    });
  });

  it('opens the create-workspace dialog for a project, never on the Global workspace', () => {
    expect(routeCreateRequest('/repo')).toEqual({ to: 'dialog', state: { repoPath: '/repo', mode: 'quick' } });
    expect(routeCreateRequest(GLOBAL_WORKSPACE_ID, 'quick')).toEqual({
      to: 'dialog',
      state: { repoPath: null, mode: 'quick' },
    });
    expect(routeCreateRequest('/repo', 'quick', { openPicker: true, stayOnBoard: true })).toEqual({
      to: 'dialog',
      state: { repoPath: '/repo', mode: 'quick', openPicker: true, stayOnBoard: true },
    });
  });
});
