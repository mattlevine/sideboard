/**
 * Gemini CLI was removed as an agent. Chats, defaults, and automations saved
 * while it was supported must still load, and must never move to another CLI
 * without saying so.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../types/thread.js';

const prevData = process.env.SIDEBOARD_APP_DATA;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-retired-'));
  process.env.SIDEBOARD_APP_DATA = dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
});

afterEach(() => {
  if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = prevData;
  delete process.env.SIDEBOARD_SECRET_VAULT;
  rmSync(dataDir, { recursive: true, force: true });
  vi.resetModules();
});

/** A worktree chat as an earlier Sideboard wrote it. */
async function savedGeminiChat(): Promise<Thread> {
  const store = await import('../store/thread-store.js');
  const chat = store.createEmptyThread({
    title: 'Arsenal',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'fix-thing',
    worktreePath: join(dataDir, 'wt'),
    repoPath: join(dataDir, 'repo'),
    agent: 'acp',
  });
  store.writeThread({
    ...chat,
    acpHarness: 'gemini',
    sessionId: 'old-session',
    messages: [
      { role: 'user', text: 'Fix the thing', ts: '2026-01-01T00:00:00.000Z' },
      { role: 'agent', text: 'Fixed.', ts: '2026-01-01T00:00:01.000Z' },
    ],
  });
  return store.readThread(chat.id)!;
}

function saveDefaults(defaults: Record<string, unknown>): void {
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ defaults }));
}

describe('a saved Gemini CLI chat', () => {
  it('loads with its transcript and still says what it ran on', async () => {
    const chat = await savedGeminiChat();
    const { agentKindLabel } = await import('./agent-label.js');
    expect(chat.acpHarness).toBe('gemini');
    expect(chat.messages.map((m) => m.text)).toEqual(['Fix the thing', 'Fixed.']);
    expect(agentKindLabel(chat.agent, chat.acpHarness)).toBe('Gemini CLI');
  });

  it('refuses a new turn instead of running on another CLI', async () => {
    const chat = await savedGeminiChat();
    const { acpAdapter } = await import('./acp.js');
    await expect(acpAdapter.buildTurn(chat, 'again')).rejects.toThrow(
      'Gemini CLI is no longer supported in Sideboard. This chat stays readable',
    );
  });

  it('keeps its harness through an option change, and cannot be switched to', async () => {
    const chat = await savedGeminiChat();
    const { applyThreadAgentPatch } = await import('../orchestrator/thread-agent-patch.js');
    const next: Partial<Thread> = {};
    // An older phone echoes the chat's own harness back with the option it changed.
    applyThreadAgentPatch(chat, { agent: 'acp', acpHarness: 'gemini' }, next);
    applyThreadAgentPatch(chat, { agent: 'acp' }, next);
    expect(next.acpHarness).toBe('gemini');
    expect(() =>
      applyThreadAgentPatch(
        { ...chat, agent: 'claude', acpHarness: undefined, messages: [] },
        { agent: 'acp', acpHarness: 'gemini' },
        {},
      ),
    ).toThrow('Gemini CLI is no longer supported');
  });

  it('opens a new tab on the default agent', async () => {
    const chat = await savedGeminiChat();
    const { createChatTab } = await import('../threads/chat-tabs.js');
    const tab = createChatTab({ fromThreadId: chat.id });
    expect(tab.agent).toBe('claude');
    expect(tab.acpHarness).toBeUndefined();
  });

  it('hands its automation to a new chat and says why', async () => {
    const chat = await savedGeminiChat();
    const store = await import('../store/schedules.js');
    const runner = await import('../orchestrator/schedule-runner.js');
    const replacement = { ...chat, id: 'new-chat', agent: 'claude', acpHarness: undefined } as Thread;
    const sent: Array<{ id: string; prompt: string }> = [];
    runner.setScheduleFireHooks({
      findThread: () => chat,
      replaceChat: () => replacement,
      send: async (id, prompt) => {
        sent.push({ id, prompt });
        return replacement;
      },
      startOrchestration: async () => replacement,
    });
    const schedule = store.createSchedule({
      name: 'Standup',
      prompt: 'Summarize open PRs',
      when: { kind: 'once', at: '2099-01-01T00:00:00.000Z' },
      threadId: chat.id,
      createdBy: 'ui',
    });
    const after = await runner.fireSchedule(schedule.id);
    runner.clearScheduleTimers();
    expect(sent[0]?.id).toBe('new-chat');
    expect(sent[0]?.prompt).toContain('Gemini CLI is no longer supported');
    expect(sent[0]?.prompt).toContain('Summarize open PRs');
    expect(store.getSchedule(schedule.id)?.threadId).toBe('new-chat');
    expect(after.lastError).toBeNull();
  });
});

describe('a saved Gemini CLI default', () => {
  it.each([
    ['named', { agent: 'acp', acpHarness: 'gemini', model: 'gemini-pro' }],
    ['omitted, which meant Gemini CLI', { agent: 'acp' }],
  ])('falls back to the built-in agent when %s', async (_name, defaults) => {
    saveDefaults(defaults);
    const settings = await import('../store/app-settings.js');
    const { retiredDefaultNotice } = await import('./agent-label.js');
    const loaded = settings.loadAppSettings();
    expect(loaded.defaults.agent).toBeUndefined();
    expect(loaded.defaults.model).toBeUndefined();
    expect(loaded.defaults.retiredDefaultAgent).toBe('gemini');
    expect(settings.resolveNewThreadOptions().agent).toBe('claude');
    expect(retiredDefaultNotice('gemini', 'claude')).toBe(
      'Gemini CLI is no longer supported, so new chats now start on Claude. Pick another default in Settings → Agents.',
    );
  });

  it('keeps the notice until the person picks a default', async () => {
    saveDefaults({ agent: 'acp', acpHarness: 'gemini' });
    const settings = await import('../store/app-settings.js');
    settings.updateDefaultsSettings({ effort: 'low' });
    expect(settings.loadAppSettings().defaults.retiredDefaultAgent).toBe('gemini');
    settings.updateDefaultsSettings({ agent: 'codex' });
    expect(settings.loadAppSettings().defaults.retiredDefaultAgent).toBeUndefined();
    expect(settings.loadAppSettings().defaults.agent).toBe('codex');
  });

  it('leaves a Copilot CLI default alone', async () => {
    saveDefaults({ agent: 'acp', acpHarness: 'copilot' });
    const settings = await import('../store/app-settings.js');
    const loaded = settings.loadAppSettings();
    expect(loaded.defaults).toMatchObject({ agent: 'acp', acpHarness: 'copilot' });
    expect(loaded.defaults.retiredDefaultAgent).toBeUndefined();
  });
});
