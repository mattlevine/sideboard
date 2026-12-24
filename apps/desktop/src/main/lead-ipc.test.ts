import { beforeEach, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({
  sendToLead: vi.fn(async () => ({ id: 'lead' })),
  startOrchestration: vi.fn(async () => ({ id: 'orch' })),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@sideboard-ai/core', () => ({
  ...core,
  isGlobalRepoPath: (p: string) => p === '__global__',
  ensureLead: vi.fn(),
  asPerson: (action: () => unknown) => action(),
  leadAgentInfo: vi.fn(),
  replaceLeadMemory: vi.fn(),
  saveLeadRole: vi.fn(),
  undoLeadMemory: vi.fn(),
}));

const { startOrchestrationFromDesktop } = await import('./lead-ipc');

describe('startOrchestrationFromDesktop', () => {
  beforeEach(() => {
    core.sendToLead.mockClear();
    core.startOrchestration.mockClear();
  });

  it('sends a Global goal to the Lead', async () => {
    await startOrchestrationFromDesktop({ goal: 'ship it', agent: 'claude', planMode: true });
    expect(core.sendToLead).toHaveBeenCalledWith({ goal: 'ship it', attachments: undefined, planMode: true, autonomy: undefined });
    expect(core.startOrchestration).not.toHaveBeenCalled();
  });

  it('creates a top-level orchestrator with the chosen agent and model for the sidebar Orchestration +', async () => {
    await startOrchestrationFromDesktop({ goal: 'ship it', agent: 'codex', model: 'gpt-5', newOrchestrator: true });
    expect(core.startOrchestration).toHaveBeenCalledWith({ goal: 'ship it', agent: 'codex', model: 'gpt-5' });
    expect(core.sendToLead).not.toHaveBeenCalled();
  });

  it('starts a pinned-repo orchestration on its own', async () => {
    await startOrchestrationFromDesktop({ goal: 'ship it', agent: 'claude', repoPath: '/repo' });
    expect(core.startOrchestration).toHaveBeenCalledWith({ goal: 'ship it', agent: 'claude', repoPath: '/repo' });
    expect(core.sendToLead).not.toHaveBeenCalled();
  });
});
