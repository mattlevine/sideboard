import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (arg?: unknown) => void>(),
  quitAndInstall: vi.fn(),
  clearRestartResume: vi.fn(),
  recordRestartResume: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0' },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) },
  Menu: {},
  shell: {},
}));
vi.mock('electron-updater', () => ({
  autoUpdater: {
    on: (event: string, fn: (arg?: unknown) => void) => mocks.handlers.set(event, fn),
    quitAndInstall: mocks.quitAndInstall,
  },
}));
vi.mock('@sideboard-ai/core', () => ({
  clearRestartResume: mocks.clearRestartResume,
  recordRestartResume: mocks.recordRestartResume,
  getOrchestrator: () => ({}),
  restartPromptDetail: () => '',
  workingChats: () => [],
}));

describe('restart to update and updater errors', () => {
  const fail = () => mocks.handlers.get('error')!(new Error('net::ERR_INTERNET_DISCONNECTED'));

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.handlers.clear();
  });

  async function load() {
    const menu = await import('./app-menu');
    menu.bindUpdaterEvents(() => null);
    return menu;
  }

  it('keeps the record when an update check fails in a process that asked for no restart', async () => {
    await load();
    fail(); // the relaunched app, offline, before it has read the record
    expect(mocks.clearRestartResume).not.toHaveBeenCalled();
  });

  it('drops the record when the install this process started fails', async () => {
    const menu = await load();
    menu.restartToUpdate();
    expect(mocks.recordRestartResume).toHaveBeenCalledOnce();
    fail();
    fail(); // a later check error is not that install
    expect(mocks.clearRestartResume).toHaveBeenCalledOnce();
  });
});

/** `index.ts` cannot be loaded in a test, so its startup order is read from the source. */
describe('desktop startup order', () => {
  it('queues the restart continue before anything can adopt a queue', () => {
    const source = readFileSync(join(__dirname, 'index.ts'), 'utf8');
    const ready = source.slice(source.indexOf('app.whenReady().then'));
    const at = (call: string) => {
      const i = ready.indexOf(call);
      expect(i, call).toBeGreaterThan(-1);
      return i;
    };
    const queued = at('await queueRestartResume(orch)');
    for (const adopts of ['setupStoreWatcher()', 'orch.healStaleRunningTurns()', 'orch.reconcile(']) {
      expect(queued, adopts).toBeLessThan(at(adopts));
    }
  });
});
