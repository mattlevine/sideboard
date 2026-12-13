import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createGlobalChat } from '../store/global-workspace.js';
import { ensureLeadAgent, LEAD_MEMORY_MAX_CHARS, readLeadMemory } from '../store/lead-agent.js';
import { callerIsLeadAgent, registerLeadMemoryTool, runLeadMemory } from './lead-memory-tool.js';

describe('lead_memory tool', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-mcp-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is offered only to the lead chat', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    const other = createGlobalChat({ agent: 'claude', title: 'Other' });
    expect(callerIsLeadAgent(lead.id)).toBe(true);
    expect(callerIsLeadAgent(other.id)).toBe(false);
    expect(callerIsLeadAgent(undefined)).toBe(false);
    expect(callerIsLeadAgent('missing-id')).toBe(false);
  });

  it('reads, adds, and tidies', () => {
    expect(runLeadMemory({ action: 'read' })).toMatchObject({ ok: true, memory: '', maxChars: LEAD_MEMORY_MAX_CHARS });
    expect(runLeadMemory({ action: 'add' })).toMatchObject({ ok: false });
    expect(runLeadMemory({ action: 'add', text: 'Prefers draft PRs' })).toMatchObject({ ok: true });
    expect(runLeadMemory({ action: 'add', text: 'Prefers draft PRs again' })).toMatchObject({ ok: true });
    expect(runLeadMemory({ action: 'tidy', text: '- Prefers draft PRs' })).toMatchObject({
      ok: true,
      memory: '- Prefers draft PRs',
    });
    expect(readLeadMemory()).toBe('- Prefers draft PRs');
  });

  it('registers one tool whose handler flags refusals as errors', async () => {
    let handler: ((args: { action: 'read' | 'add' | 'tidy'; text?: string }) => Promise<unknown>) | null = null;
    const names: string[] = [];
    const server = {
      tool: (name: string, _d: string, _s: unknown, fn: typeof handler) => {
        names.push(name);
        handler = fn;
      },
    } as unknown as McpServer;
    registerLeadMemoryTool(server);
    expect(names).toEqual(['lead_memory']);
    const refused = (await handler!({ action: 'tidy', text: 'x'.repeat(LEAD_MEMORY_MAX_CHARS + 1) })) as {
      isError?: boolean;
    };
    expect(refused.isError).toBe(true);
    const ok = (await handler!({ action: 'add', text: 'fact' })) as { isError?: boolean };
    expect(ok.isError).toBeUndefined();
  });
});
