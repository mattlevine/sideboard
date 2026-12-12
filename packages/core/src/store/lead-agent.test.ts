import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGlobalChat } from './global-workspace.js';
import {
  addLeadMemory,
  ensureLeadAgent,
  findLeadAgent,
  formatLeadTurnBlock,
  leadAgentInfo,
  leadTurnBlockFor,
  isLeadAgentThread,
  LEAD_AGENT_SOURCE_REF,
  LEAD_MEMORY_MAX_CHARS,
  LEAD_ROLE_MAX_CHARS,
  loadLeadRole,
  readLeadMemory,
  replaceLeadMemory,
  saveLeadRole,
} from './lead-agent.js';
import { updateThread } from './thread-store.js';

describe('lead-agent', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('has no lead until one is created', () => {
    createGlobalChat({ agent: 'claude', title: 'Other orchestration' });
    expect(findLeadAgent()).toBeNull();
  });

  it('creates one lead and returns the same chat after that', () => {
    const first = ensureLeadAgent(createGlobalChat);
    expect(first.title).toBe('Lead');
    expect(first.sourceType).toBe('orchestration');
    expect(isLeadAgentThread(first)).toBe(true);
    const again = ensureLeadAgent(createGlobalChat);
    expect(again.id).toBe(first.id);
    expect(findLeadAgent()?.id).toBe(first.id);
  });

  it('follows a quota continuation, which copies sourceRef', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    // createQuotaFailoverChat stamps the continuation with the original's sourceRef.
    const next = createGlobalChat({ agent: 'claude', sourceRef: LEAD_AGENT_SOURCE_REF });
    updateThread(next.id, { quotaContinuedFromId: lead.id, createdAt: '2999-01-01T00:00:00.000Z' });
    expect(findLeadAgent()?.id).toBe(next.id);
    // The drained original archives; the continuation is still the lead.
    updateThread(lead.id, { status: 'archived' });
    expect(ensureLeadAgent(createGlobalChat).id).toBe(next.id);
  });

  it('opens a new lead after the last one is archived, keeping role and memory', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    saveLeadRole('Engineering lead');
    addLeadMemory('Prefers one PR per slice');
    updateThread(lead.id, { status: 'archived' });
    const next = ensureLeadAgent(createGlobalChat);
    expect(next.id).not.toBe(lead.id);
    expect(loadLeadRole()).toBe('Engineering lead');
    expect(readLeadMemory()).toBe('- Prefers one PR per slice');
  });

  it('trims and caps the role', () => {
    expect(loadLeadRole()).toBe('');
    expect(saveLeadRole('  Lead for the app repo  ')).toBe('Lead for the app repo');
    expect(loadLeadRole()).toBe('Lead for the app repo');
    expect(saveLeadRole('x'.repeat(LEAD_ROLE_MAX_CHARS + 50))).toHaveLength(LEAD_ROLE_MAX_CHARS);
  });

  it('adds one line per entry and refuses past the cap', () => {
    expect(addLeadMemory('Ships on Fridays').ok).toBe(true);
    expect(addLeadMemory('- Owns the phone app\nand the relay').ok).toBe(true);
    expect(readLeadMemory()).toBe('- Ships on Fridays\n- Owns the phone app and the relay');
    expect(addLeadMemory('   ').ok).toBe(false);

    const big = addLeadMemory('y'.repeat(LEAD_MEMORY_MAX_CHARS));
    expect(big.ok).toBe(false);
    expect(big.ok ? '' : big.error).toMatch(/Tidy it first/);
    expect(readLeadMemory()).toBe('- Ships on Fridays\n- Owns the phone app and the relay');
  });

  it('tidy replaces the whole memory and refuses text over the cap', () => {
    addLeadMemory('Old fact');
    const tidy = replaceLeadMemory('- New fact');
    expect(tidy).toMatchObject({ ok: true, memory: '- New fact', chars: 10, maxChars: LEAD_MEMORY_MAX_CHARS });
    expect(replaceLeadMemory('z'.repeat(LEAD_MEMORY_MAX_CHARS + 1)).ok).toBe(false);
    expect(readLeadMemory()).toBe('- New fact');
    expect(replaceLeadMemory('').ok).toBe(true);
    expect(readLeadMemory()).toBe('');
  });

  it('formats the turn block with role and memory, or placeholders', () => {
    expect(formatLeadTurnBlock('', '')).toContain('(not set)');
    expect(formatLeadTurnBlock('', '')).toContain('(empty)');
    saveLeadRole('Engineering lead');
    addLeadMemory('Ships on Fridays');
    const block = formatLeadTurnBlock();
    expect(block).toContain('lead_memory');
    expect(block).toContain('Role (Settings → Agents):\nEngineering lead');
    expect(block).toContain(`Memory (18/${LEAD_MEMORY_MAX_CHARS} chars):\n- Ships on Fridays`);
  });
});

describe('leadTurnBlockFor', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-turn-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('sends role and memory in full once per session, and again when either changes', () => {
    saveLeadRole('Engineering lead');
    addLeadMemory('Ships on Fridays');
    // Fresh turn: no session yet.
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: null })).toContain('- Ships on Fridays');
    // The resumed turn in the session that fresh turn started.
    const same = leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' });
    expect(same).toContain('unchanged');
    expect(same).not.toContain('Ships on Fridays');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' })).toContain('unchanged');

    addLeadMemory('Owns the relay');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' })).toContain('- Owns the relay');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' })).toContain('unchanged');

    saveLeadRole('Product lead');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' })).toContain('Product lead');
  });

  it('sends in full to a new session, a reset session, and a quota continuation', () => {
    addLeadMemory('Ships on Fridays');
    leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' });
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' })).toContain('unchanged');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: 's-2' })).toContain('Ships on Fridays');
    expect(leadTurnBlockFor({ id: 'lead-1', sessionId: null })).toContain('Ships on Fridays');
    expect(leadTurnBlockFor({ id: 'lead-2', sessionId: 's-2' })).toContain('Ships on Fridays');
  });

  it('keeps the role when the delivery record is written', () => {
    saveLeadRole('Engineering lead');
    leadTurnBlockFor({ id: 'lead-1', sessionId: 's-1' });
    expect(loadLeadRole()).toBe('Engineering lead');
  });
});

describe('leadAgentInfo', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-info-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reports no lead, then the lead, role, and memory size', () => {
    expect(leadAgentInfo()).toMatchObject({ threadId: null, role: '', memoryChars: 0 });
    const lead = ensureLeadAgent(createGlobalChat);
    saveLeadRole('Engineering lead');
    addLeadMemory('Ships on Fridays');
    expect(leadAgentInfo()).toEqual({
      threadId: lead.id,
      role: 'Engineering lead',
      memoryChars: 18,
      maxMemoryChars: LEAD_MEMORY_MAX_CHARS,
      maxRoleChars: LEAD_ROLE_MAX_CHARS,
    });
  });
});
