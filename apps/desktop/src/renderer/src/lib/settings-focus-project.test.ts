import { describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';
import { settingsFocusProject } from './settings-focus-project';

const projects = [{ path: '/r/sideboard' }, { path: '/r/site' }];
const chat = { repoPath: '/r/sideboard', sourceType: 'branch' as const };

describe('settingsFocusProject', () => {
  it("opens on the open chat's registered project", () => {
    expect(settingsFocusProject('thread', chat, projects)).toBe('/r/sideboard');
    expect(settingsFocusProject('thread', { ...chat, repoPath: '/r/site/' }, projects)).toBe('/r/site');
  });

  it('opens global from Home and the other boards', () => {
    expect(settingsFocusProject('board', chat, projects)).toBeNull();
    expect(settingsFocusProject('orchestration', chat, projects)).toBeNull();
  });

  it('opens global with no chat selected', () => {
    expect(settingsFocusProject('thread', null, projects)).toBeNull();
  });

  it('opens global from a Global or orchestration chat', () => {
    expect(
      settingsFocusProject('thread', { repoPath: GLOBAL_WORKSPACE_ID, sourceType: 'branch' }, projects),
    ).toBeNull();
    expect(settingsFocusProject('thread', { ...chat, sourceType: 'orchestration' }, projects)).toBeNull();
  });

  it("opens global for an archived chat from History whose project was removed", () => {
    const archived = { repoPath: '/r/removed', sourceType: 'branch' as const };
    expect(settingsFocusProject('thread', archived, projects)).toBeNull();
    expect(settingsFocusProject('thread', chat, [])).toBeNull();
  });
});
