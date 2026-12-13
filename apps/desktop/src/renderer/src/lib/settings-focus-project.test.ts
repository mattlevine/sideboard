import { describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';
import { settingsFocusProject } from './settings-focus-project';

const chat = { repoPath: '/r/sideboard', sourceType: 'branch' as const };

describe('settingsFocusProject', () => {
  it("opens on the open chat's project", () => {
    expect(settingsFocusProject('thread', chat)).toBe('/r/sideboard');
  });

  it('opens global from Home and the other boards', () => {
    for (const view of ['board', 'needs-you', 'org-chart', 'automations', 'orchestration'] as const) {
      expect(settingsFocusProject(view, chat)).toBeNull();
    }
  });

  it('opens global with no chat selected', () => {
    expect(settingsFocusProject('thread', null)).toBeNull();
  });

  it('opens global from a Global or orchestration chat', () => {
    expect(settingsFocusProject('thread', { repoPath: GLOBAL_WORKSPACE_ID, sourceType: 'branch' })).toBeNull();
    expect(
      settingsFocusProject('thread', { repoPath: '/r/sideboard', sourceType: 'orchestration' }),
    ).toBeNull();
  });

  it('opens global when the chat has no project path', () => {
    for (const repoPath of ['', '/', '.']) {
      expect(settingsFocusProject('thread', { repoPath, sourceType: 'branch' })).toBeNull();
    }
  });
});
