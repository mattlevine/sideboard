import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGlobalChat } from '../store/global-workspace.js';
import { ensureRootOrchestrator } from '../store/root-orchestrator.js';
import { createQuotaFailoverChat } from '../orchestrator/quota-failover.js';
import { readThread } from '../store/thread-store.js';
import { routeListenerWake } from './route.js';

describe('routeListenerWake fallback', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-listener-route-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('opens a new orchestration instead of waking the Chief of Staff (or its quota chain)', () => {
    const top = ensureRootOrchestrator();
    createQuotaFailoverChat(readThread(top.id)!, 'codex', 'usage limit');
    expect(routeListenerWake(join(dataDir, 'repo'))).toEqual({ targetId: null });
  });

  it('falls back to another orchestrator when one exists', () => {
    ensureRootOrchestrator();
    const release = createGlobalChat({ agent: 'claude', sourceRef: 'Release' });
    expect(routeListenerWake(join(dataDir, 'repo'))).toEqual({ targetId: release.id });
  });
});
