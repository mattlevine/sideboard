import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGlobalChat } from './global-workspace.js';
import {
  addLeadMemory,
  ensureLeadAgent,
  formatLeadTurnBlock,
  leadAgentInfo,
  leadAnswersWorkerAsks,
  saveLeadAnswersWorkerAsks,
  leadTurnBlockFor,
  isLeadAgentThread,
  leadMemoryPath,
  LEAD_MEMORY_MAX_CHARS,
  LEAD_ROLE_MAX_CHARS,
  loadLeadRole,
  readLeadMemory,
  replaceLeadMemory,
  resolveLeadAgent,
  undoLeadMemory,
  saveLeadRole,
} from './lead-agent.js';
import { deleteThreadRecord, updateThread } from './thread-store.js';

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
    expect(resolveLeadAgent()).toBeNull();
  });

  it('creates one lead and returns the same chat after that', () => {
    const first = ensureLeadAgent(createGlobalChat);
    expect(first.title).toBe('Lead');
    expect(first.sourceType).toBe('orchestration');
    expect(isLeadAgentThread(first)).toBe(true);
    const again = ensureLeadAgent(createGlobalChat);
    expect(again.id).toBe(first.id);
    expect(resolveLeadAgent()?.id).toBe(first.id);
    const record = JSON.parse(readFileSync(join(dataDir, 'lead-agent.json'), 'utf8'));
    expect(record.leads.default.threadId).toBe(first.id);
  });

  it('is decided by the record, never by goal, title, or sourceRef', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    const lookalike = createGlobalChat({ agent: 'claude', title: 'Lead', sourceRef: 'Lead agent' });
    const sub = createGlobalChat({
      agent: 'claude',
      sourceRef: 'Lead',
      parentThreadId: lead.id,
      subOrchestrator: true,
    });
    expect(isLeadAgentThread(lookalike)).toBe(false);
    expect(isLeadAgentThread(sub)).toBe(false);
    expect(resolveLeadAgent()?.id).toBe(lead.id);
  });

  it('stays the lead after a rename', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    updateThread(lead.id, { title: 'Chief of staff' });
    expect(isLeadAgentThread({ id: lead.id })).toBe(true);
  });

  it('follows quota continuations forward, newest live chat first', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    const next = createGlobalChat({ agent: 'claude' });
    updateThread(next.id, { quotaContinuedFromId: lead.id, createdAt: '2999-01-01T00:00:00.000Z' });
    updateThread(lead.id, { quotaContinuationIds: [next.id] });
    expect(resolveLeadAgent()?.id).toBe(next.id);
    expect(isLeadAgentThread(lead)).toBe(false);
    // The drained original archives; a second continuation is reached through the first.
    updateThread(lead.id, { status: 'archived' });
    const third = createGlobalChat({ agent: 'claude' });
    updateThread(third.id, { quotaContinuedFromId: next.id, createdAt: '2999-02-01T00:00:00.000Z' });
    expect(resolveLeadAgent()?.id).toBe(third.id);
    expect(ensureLeadAgent(createGlobalChat).id).toBe(third.id);
  });

  it('keeps the live continuation after History purges the original record', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    const next = createGlobalChat({ agent: 'claude' });
    updateThread(next.id, { quotaContinuedFromId: lead.id, createdAt: '2999-01-01T00:00:00.000Z' });
    deleteThreadRecord(lead.id);
    expect(resolveLeadAgent()?.id).toBe(next.id);
    // The record moved to the live chat, and ensure does not open a new one.
    const record = JSON.parse(readFileSync(join(dataDir, 'lead-agent.json'), 'utf8'));
    expect(record.leads.default.threadId).toBe(next.id);
    expect(ensureLeadAgent(createGlobalChat).id).toBe(next.id);
  });

  it('keeps the shape for more than one lead', () => {
    ensureLeadAgent(createGlobalChat);
    saveLeadRole('Engineering lead');
    addLeadMemory('Ships on Fridays');
    const record = JSON.parse(readFileSync(join(dataDir, 'lead-agent.json'), 'utf8'));
    expect(Object.keys(record.leads)).toEqual(['default']);
    expect(record.leads.default.role).toBe('Engineering lead');
    expect(leadMemoryPath()).toBe(join(dataDir, 'lead-memory', 'default.md'));
    expect(existsSync(leadMemoryPath())).toBe(true);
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
    expect(block).toContain('Role (the person sets it):\nEngineering lead');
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
      memory: '- Ships on Fridays',
      canUndoMemory: true,
      memoryChars: 18,
      maxMemoryChars: LEAD_MEMORY_MAX_CHARS,
      maxRoleChars: LEAD_ROLE_MAX_CHARS,
      answersWorkerAsks: false,
    });
  });
});

describe('lead memory undo', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-undo-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('restores the memory from before the last change, and undo again swaps back', () => {
    expect(undoLeadMemory()).toBeNull();
    addLeadMemory('Ships on Fridays');
    replaceLeadMemory('- Ships on Thursdays');
    expect(undoLeadMemory()).toBe('- Ships on Fridays');
    expect(readLeadMemory()).toBe('- Ships on Fridays');
    expect(undoLeadMemory()).toBe('- Ships on Thursdays');
  });

  it('keeps the current memory when a write changes nothing', () => {
    addLeadMemory('Ships on Fridays');
    replaceLeadMemory('- Ships on Fridays');
    expect(undoLeadMemory()).toBe('');
  });
});

describe('lead answers workers switch', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-answers-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is off by default and persists on the Lead record next to the role', () => {
    expect(leadAnswersWorkerAsks()).toBe(false);
    expect(leadAgentInfo().answersWorkerAsks).toBe(false);
    saveLeadRole('Engineering lead');
    expect(saveLeadAnswersWorkerAsks(true)).toBe(true);
    const record = JSON.parse(readFileSync(join(dataDir, 'lead-agent.json'), 'utf8'));
    expect(record.leads.default).toMatchObject({ role: 'Engineering lead', answersWorkerAsks: true });
    expect(leadAgentInfo().answersWorkerAsks).toBe(true);
    expect(saveLeadAnswersWorkerAsks(false)).toBe(false);
    expect(loadLeadRole()).toBe('Engineering lead');
  });
});
