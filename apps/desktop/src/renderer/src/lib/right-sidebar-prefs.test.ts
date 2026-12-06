import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeBesideArtifactClearsPref,
  isRightSidebarShown,
  readRightSidebarBesideArtifact,
  readRightSidebarLower,
  readRightSidebarOpen,
  readRightSidebarWidth,
  readTerminalSplit,
  RIGHT_SIDEBAR_WIDTH_FALLBACK,
  shouldResetParkedSidebarPanes,
  writeRightSidebarBesideArtifact,
  writeRightSidebarLower,
  writeRightSidebarOpen,
  writeRightSidebarWidth,
  writeTerminalSplit,
} from './right-sidebar-prefs';

function installLocalStorageMock() {
  const store = new Map<string, string>();
  const mock = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mock,
    configurable: true,
    writable: true,
  });
}

describe('right-sidebar-prefs', () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('defaults open, then remembers per worktree without cross-bleed', () => {
    expect(readRightSidebarOpen('/wt/monaco')).toBe(true);
    writeRightSidebarOpen('/wt/monaco', false);
    expect(readRightSidebarOpen('/wt/monaco')).toBe(false);
    expect(readRightSidebarOpen('/wt/cruzeiro')).toBe(true);
    writeRightSidebarOpen('/wt/cruzeiro/', true);
    expect(readRightSidebarOpen('/wt/monaco')).toBe(false);
    expect(readRightSidebarOpen('/wt/cruzeiro')).toBe(true);
  });

  it('remembers width per worktree without cross-bleed', () => {
    expect(readRightSidebarWidth('/wt/monaco')).toBe(RIGHT_SIDEBAR_WIDTH_FALLBACK);
    writeRightSidebarWidth('/wt/monaco', 400);
    expect(readRightSidebarWidth('/wt/monaco')).toBe(400);
    expect(readRightSidebarWidth('/wt/cruzeiro')).toBe(RIGHT_SIDEBAR_WIDTH_FALLBACK);
    writeRightSidebarWidth('/wt/cruzeiro', 500);
    expect(readRightSidebarWidth('/wt/monaco')).toBe(400);
    expect(readRightSidebarWidth('/wt/cruzeiro')).toBe(500);
  });

  it('remembers the lower tab per worktree without cross-bleed', () => {
    expect(readRightSidebarLower('/wt/monaco')).toBeNull();
    writeRightSidebarLower('/wt/monaco', 'terminal');
    expect(readRightSidebarLower('/wt/monaco')).toBe('terminal');
    expect(readRightSidebarLower('/wt/monaco/')).toBe('terminal');
    expect(readRightSidebarLower('/wt/cruzeiro')).toBeNull();
    writeRightSidebarLower('/wt/cruzeiro', 'setup');
    expect(readRightSidebarLower('/wt/monaco')).toBe('terminal');
    expect(readRightSidebarLower('/wt/cruzeiro')).toBe('setup');
  });

  it('remembers a 2-pane terminal split per worktree', () => {
    expect(readTerminalSplit('/wt/monaco')).toBe(false);
    writeTerminalSplit('/wt/monaco', true);
    expect(readTerminalSplit('/wt/monaco')).toBe(true);
    expect(readTerminalSplit('/wt/monaco/')).toBe(true);
    expect(readTerminalSplit('/wt/cruzeiro')).toBe(false);
    writeTerminalSplit('/wt/monaco', false);
    expect(readTerminalSplit('/wt/monaco')).toBe(false);
  });

  it('falls back to legacy global key only when worktree is unset', () => {
    localStorage.setItem('sideboard.rightSidebar', '0');
    expect(readRightSidebarOpen(null)).toBe(false);
    writeRightSidebarOpen(null, true);
    expect(localStorage.getItem('sideboard.rightSidebar')).toBe('1');
    writeRightSidebarOpen('/wt/monaco', false);
    expect(localStorage.getItem('sideboard.rightSidebar')).toBe('1');
  });

  it('does not reset parked panes when switching chats on the same worktree', () => {
    expect(shouldResetParkedSidebarPanes('/wt/monaco', '/wt/monaco/')).toBe(false);
    expect(shouldResetParkedSidebarPanes('/wt/monaco', '/wt/cruzeiro')).toBe(true);
  });

  it('remembers keeping the sidebar beside an artifact, default off', () => {
    expect(readRightSidebarBesideArtifact()).toBe(false);
    writeRightSidebarBesideArtifact(true);
    expect(readRightSidebarBesideArtifact()).toBe(true);
    writeRightSidebarBesideArtifact(false);
    expect(readRightSidebarBesideArtifact()).toBe(false);
  });

  it('shows beside an artifact only when it peeked or the person keeps it there', () => {
    const base = { available: true, artifactColumnOpen: true, open: true, peek: false, besideArtifact: false };
    expect(isRightSidebarShown(base)).toBe(false);
    expect(isRightSidebarShown({ ...base, besideArtifact: true })).toBe(true);
    expect(isRightSidebarShown({ ...base, besideArtifact: true, open: false })).toBe(false);
    expect(isRightSidebarShown({ ...base, open: false, peek: true })).toBe(true);
    expect(isRightSidebarShown({ ...base, artifactColumnOpen: false })).toBe(true);
    expect(isRightSidebarShown({ ...base, artifactColumnOpen: false, open: false, peek: true })).toBe(false);
    expect(isRightSidebarShown({ ...base, available: false, besideArtifact: true })).toBe(false);
  });

  it('closing beside an artifact clears the setting only when it was showing the sidebar', () => {
    expect(closeBesideArtifactClearsPref({ open: true, besideArtifact: true })).toBe(true);
    // Opened by itself (peek) while this workspace is closed: keep the setting.
    expect(closeBesideArtifactClearsPref({ open: false, besideArtifact: true })).toBe(false);
    expect(closeBesideArtifactClearsPref({ open: true, besideArtifact: false })).toBe(false);
  });
});
