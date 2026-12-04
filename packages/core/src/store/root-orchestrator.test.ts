import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpArchiveBlockedReason } from '../mcp/archive-guard.js';
import { createQuotaFailoverChat } from '../orchestrator/quota-failover.js';
import {
  defaultOrchestratorParentId,
  ensureRootOrchestrator,
  findRootOrchestrator,
} from './root-orchestrator.js';
import { createGlobalChat, healOrchestrationSoccerTitles } from './global-workspace.js';
import { listThreads, readThread, updateThread } from './thread-store.js';

describe('root-orchestrator', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-root-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is created lazily, once', () => {
    expect(findRootOrchestrator()).toBeNull();
    const first = ensureRootOrchestrator();
    expect(first.rootOrchestrator).toBe(true);
    expect(first.title).toBe('Chief of Staff');
    expect(first.sourceType).toBe('orchestration');
    expect(first.parentThreadId).toBeNull();
    const again = ensureRootOrchestrator();
    expect(again.id).toBe(first.id);
    expect(listThreads().filter((t) => t.rootOrchestrator)).toHaveLength(1);
    expect(readThread(first.id)?.rootOrchestrator).toBe(true);
  });

  it('stores the Chief of Staff goal and refuses MCP archive', () => {
    const top = ensureRootOrchestrator();
    expect(top.sourceRef).toMatch(/^Chief of Staff: /);
    expect(mcpArchiveBlockedReason(top)).toContain('archive the Chief of Staff');
  });

  it('keeps its title through the soccer-nickname heal', () => {
    const top = ensureRootOrchestrator();
    healOrchestrationSoccerTitles();
    expect(readThread(top.id)?.title).toBe('Chief of Staff');
  });

  it('is the default parent for a new orchestrator', () => {
    const parentId = defaultOrchestratorParentId();
    const orchestrator = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: parentId });
    expect(orchestrator.parentThreadId).toBe(parentId);
    expect(findRootOrchestrator()?.id).toBe(parentId);
    expect(orchestrator.rootOrchestrator).toBeUndefined();
  });

  it('recreates after the old one is archived', () => {
    const first = ensureRootOrchestrator();
    updateThread(first.id, { status: 'archived' });
    const next = ensureRootOrchestrator();
    expect(next.id).not.toBe(first.id);
  });

  it('MCP archive refuses it', () => {
    const top = ensureRootOrchestrator();
    expect(mcpArchiveBlockedReason(top)).toMatch(/Chief of Staff/);
    const orchestrator = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: top.id });
    expect(mcpArchiveBlockedReason(orchestrator)).toBeNull();
  });

  it('follows a quota continuation to the new tip', () => {
    const top = ensureRootOrchestrator();
    const tip = createQuotaFailoverChat(top, 'codex', 'limit hit');
    expect(tip.rootOrchestrator).toBe(true);
    expect(tip.quotaContinuedFromId).toBe(top.id);
    expect(findRootOrchestrator()?.id).toBe(tip.id);
    expect(ensureRootOrchestrator().id).toBe(tip.id);
  });

  it('updateThread refuses a parent cycle', () => {
    const a = createGlobalChat({ agent: 'claude', sourceRef: 'A' });
    const b = createGlobalChat({ agent: 'claude', sourceRef: 'B', parentThreadId: a.id });
    expect(() => updateThread(a.id, { parentThreadId: b.id })).toThrow(/cycle/);
    expect(() => updateThread(a.id, { parentThreadId: a.id })).toThrow(/cycle/);
    expect(readThread(a.id)?.parentThreadId).toBeNull();
  });
});
