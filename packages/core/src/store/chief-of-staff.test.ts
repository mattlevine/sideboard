import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpArchiveBlockedReason } from '../mcp/archive-guard.js';
import { createQuotaFailoverChat } from '../orchestrator/quota-failover.js';
import {
  CHIEF_OF_STAFF_TITLE,
  defaultManagerParentId,
  ensureChiefOfStaff,
  findChiefOfStaff,
} from './chief-of-staff.js';
import { createGlobalChat, healOrchestrationSoccerTitles } from './global-workspace.js';
import { listThreads, readThread, updateThread } from './thread-store.js';

describe('chief-of-staff', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-cos-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is created lazily, once', () => {
    expect(findChiefOfStaff()).toBeNull();
    const first = ensureChiefOfStaff();
    expect(first.chiefOfStaff).toBe(true);
    expect(first.title).toBe(CHIEF_OF_STAFF_TITLE);
    expect(first.sourceType).toBe('orchestration');
    expect(first.parentThreadId).toBeNull();
    const again = ensureChiefOfStaff();
    expect(again.id).toBe(first.id);
    expect(listThreads().filter((t) => t.chiefOfStaff)).toHaveLength(1);
    expect(readThread(first.id)?.chiefOfStaff).toBe(true);
  });

  it('keeps its title through the soccer-nickname heal', () => {
    const cos = ensureChiefOfStaff();
    healOrchestrationSoccerTitles();
    expect(readThread(cos.id)?.title).toBe(CHIEF_OF_STAFF_TITLE);
  });

  it('is the default parent for a new manager', () => {
    const parentId = defaultManagerParentId();
    const manager = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: parentId });
    expect(manager.parentThreadId).toBe(parentId);
    expect(findChiefOfStaff()?.id).toBe(parentId);
    expect(manager.chiefOfStaff).toBeUndefined();
  });

  it('recreates after the old one is archived', () => {
    const first = ensureChiefOfStaff();
    updateThread(first.id, { status: 'archived' });
    const next = ensureChiefOfStaff();
    expect(next.id).not.toBe(first.id);
  });

  it('MCP archive refuses it', () => {
    const cos = ensureChiefOfStaff();
    expect(mcpArchiveBlockedReason(cos)).toMatch(/Chief of Staff/);
    const manager = createGlobalChat({ agent: 'claude', sourceRef: 'Reviews', parentThreadId: cos.id });
    expect(mcpArchiveBlockedReason(manager)).toBeNull();
  });

  it('follows a quota continuation to the new tip', () => {
    const cos = ensureChiefOfStaff();
    const tip = createQuotaFailoverChat(cos, 'codex', 'limit hit');
    expect(tip.chiefOfStaff).toBe(true);
    expect(tip.quotaContinuedFromId).toBe(cos.id);
    expect(findChiefOfStaff()?.id).toBe(tip.id);
    expect(ensureChiefOfStaff().id).toBe(tip.id);
  });

  it('updateThread refuses a parent cycle', () => {
    const a = createGlobalChat({ agent: 'claude', sourceRef: 'A' });
    const b = createGlobalChat({ agent: 'claude', sourceRef: 'B', parentThreadId: a.id });
    expect(() => updateThread(a.id, { parentThreadId: b.id })).toThrow(/cycle/);
    expect(() => updateThread(a.id, { parentThreadId: a.id })).toThrow(/cycle/);
    expect(readThread(a.id)?.parentThreadId).toBeNull();
  });
});
