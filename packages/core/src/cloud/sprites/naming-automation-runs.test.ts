import { describe, expect, it } from 'vitest';
import { automationCents, workspaceCents } from './cost.js';
import { automationWorkspaceName, hostTokenSpec, isAutomationResource, isRunSprite, parseWorkspaceSpriteName, workspaceSpriteName } from './naming.js';
import type { UsageRow } from './sprites-api.js';

/** A prompt automation's workspace on Sprites (docs/system/cloud-automations-prompts.md). */

const used = (sprite: string): UsageRow => ({ sprite, cpuSec: 3600, memoryByteSec: 0, hotStorageByteSec: 0, writeRequests: 0, lastRecordedAt: null });

describe('a prompt run’s Sprite', () => {
  const run = automationWorkspaceName('sbsp', 'pa-0123');
  const workspace = workspaceSpriteName('sbsp', 'proj_1', 'op-1');

  it('is a workspace to the host token and to Lock', () => {
    expect(run.startsWith(hostTokenSpec('sbsp').namePrefix!)).toBe(true);
    expect(isRunSprite('sbsp', run)).toBe(true);
    expect(parseWorkspaceSpriteName('sbsp', run)).toMatchObject({ proj8: 'autoruns', recoveries: 0 });
    expect(automationWorkspaceName('sbsp', 'pa-0123')).toBe(run);
  });

  it('is paid from the automations’ budget and not the workspaces’', () => {
    expect([isAutomationResource('sbsp', run), isAutomationResource('sbsp', workspace)]).toEqual([true, false]);
    const rows = [used(run), used(workspace)];
    expect(automationCents(rows, 'sbsp')).toBeCloseTo(3.85);
    expect(workspaceCents(rows, 'sbsp')).toBeCloseTo(3.85);
  });
});
