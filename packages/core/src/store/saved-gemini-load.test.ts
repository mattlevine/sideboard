import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prevData = process.env.SIDEBOARD_APP_DATA;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-gemini-load-'));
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

/** Gemini CLI is not a harness any more; files that name it still have to load. */
describe('saved data naming gemini', () => {
  it('loads a chat with its transcript and drops the harness', async () => {
    const store = await import('./thread-store.js');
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
      acpHarness: 'gemini' as never,
      messages: [{ role: 'user', text: 'Fix the thing', ts: '2026-01-01T00:00:00.000Z' }],
    });
    // A fresh launch: nothing cached, so the file is parsed from disk.
    vi.resetModules();
    const next = await import('./thread-store.js');
    const loaded = next.readThread(chat.id)!;
    expect(loaded.messages.map((m) => m.text)).toEqual(['Fix the thing']);
    expect(loaded.acpHarness).toBeUndefined();
    expect(next.listThreads().map((t) => t.id)).toContain(chat.id);
  });

  it('names the Settings default on an ACP chat saved without a harness', async () => {
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({ defaults: { agent: 'acp', acpHarness: 'antigravity' } }),
    );
    const store = await import('./thread-store.js');
    const chat = store.createEmptyThread({
      title: 'Ajax',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'fix-other',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'acp',
    });
    store.writeThread(chat);
    vi.resetModules();
    const next = await import('./thread-store.js');
    expect(next.readThread(chat.id)?.acpHarness).toBe('antigravity');
  });

  it('loads a default agent setting', async () => {
    writeFileSync(
      join(dataDir, 'settings.json'),
      JSON.stringify({ defaults: { agent: 'acp', acpHarness: 'gemini' } }),
    );
    const settings = await import('./app-settings.js');
    expect(settings.loadAppSettings().defaults.agent).toBe('acp');
    expect(settings.loadAppSettings().defaults.acpHarness).toBeUndefined();
  });
});
