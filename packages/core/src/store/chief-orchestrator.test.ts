import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpArchiveBlockedReason } from '../mcp/archive-guard.js';
import { createQuotaFailoverChat } from '../orchestrator/quota-failover.js';
import {
  defaultOrchestratorParentId,
  ensureChiefOrchestrator,
  findChiefOrchestrator,
} from './chief-orchestrator.js';
import { createGlobalChat, healOrchestrationSoccerTitles } from './global-workspace.js';
import { listThreads, readThread, updateThread } from './thread-store.js';

describe('chief-orchestrator', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-chief-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is created lazily, once', () => {
    expect(findChiefOrchestrator()).toBeNull();
    const first = ensureChiefOrchestrator();
    expect(first.chiefOrchestrator).toBe(true);
    expect(first.title).toBe('Chief Orchestrator');
    expect(first.sourceType).toBe('orchestration');
    expect(first.parentThreadId).toBeNull();
    const again = ensureChiefOrchestrator();
    expect(again.id).toBe(first.id);
    expect(listThreads().filter((t) => t.chiefOrchestrator)).toHaveLength(1);
    expect(readThread(first.id)?.chiefOrchestrator).toBe(true);
  });

  it('stores the Chief Orchestrator goal and refuses MCP archive', () => {
    const chief = ensureChiefOrchestrator();
    expect(chief.sourceRef).toMatch(/^Chief Orchestrator: /);
    expect(mcpArchiveBlockedReason(chief)).toContain('archive the Chief Orchestrator');
  });

  it('keeps its title through the soccer-nickname heal', () => {
    const chief = ensureChiefOrchestrator();
    healOrchestrationSoccerTitles();
    expect(readThread(chief.id)?.title).toBe('Chief Orchestrator');
  });

  it('is the default parent for a new orchestrator', () => {
    const parentId = defaultOrchestratorParentId();
    const orchestrator = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: parentId });
    expect(orchestrator.parentThreadId).toBe(parentId);
    expect(findChiefOrchestrator()?.id).toBe(parentId);
    expect(orchestrator.chiefOrchestrator).toBeUndefined();
  });

  it('recreates after the old one is archived', () => {
    const first = ensureChiefOrchestrator();
    updateThread(first.id, { status: 'archived' });
    const next = ensureChiefOrchestrator();
    expect(next.id).not.toBe(first.id);
  });

  it('MCP archive refuses it', () => {
    const chief = ensureChiefOrchestrator();
    expect(mcpArchiveBlockedReason(chief)).toMatch(/Chief Orchestrator/);
    const orchestrator = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: chief.id });
    expect(mcpArchiveBlockedReason(orchestrator)).toBeNull();
  });

  it('follows a quota continuation to the new tip', () => {
    const chief = ensureChiefOrchestrator();
    const tip = createQuotaFailoverChat(chief, 'codex', 'limit hit');
    expect(tip.chiefOrchestrator).toBe(true);
    expect(tip.quotaContinuedFromId).toBe(chief.id);
    expect(findChiefOrchestrator()?.id).toBe(tip.id);
    expect(ensureChiefOrchestrator().id).toBe(tip.id);
  });

  it('updateThread refuses a parent cycle', () => {
    const a = createGlobalChat({ agent: 'claude', sourceRef: 'A' });
    const b = createGlobalChat({ agent: 'claude', sourceRef: 'B', parentThreadId: a.id });
    expect(() => updateThread(a.id, { parentThreadId: b.id })).toThrow(/cycle/);
    expect(() => updateThread(a.id, { parentThreadId: a.id })).toThrow(/cycle/);
    expect(readThread(a.id)?.parentThreadId).toBeNull();
  });
});
