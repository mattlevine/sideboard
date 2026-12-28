import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAccountsState } from './managed-accounts.js';
import { activeAgentLimit, noteAgentLimit } from './agent-limits.js';

let accounts: ManagedAccountsState;
vi.mock('./app-settings.js', () => ({ loadAppSettings: () => ({ accounts }) }));

const LIMIT = 'You’ve hit your usage limit. Try again at 8:58 AM.';
const now = new Date(2026, 11, 28, 6, 0);
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-agent-limits-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  accounts = {
    accounts: [
      { id: 'work', kind: 'codex', label: 'Work', configDir: '/w', createdAt: now.toISOString() },
    ],
    activeClaudeAccountId: null,
    activeCodexAccountId: null,
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('agent limits', () => {
  it('remembers the account the failed chat ran on, not the others', () => {
    noteAgentLimit({ agent: 'codex', accountId: null }, LIMIT, now);
    // A new chat would use the system default, which is limited.
    expect(activeAgentLimit({ agent: 'codex' }, now)?.resetKnown).toBe(true);
    expect(activeAgentLimit({ agent: 'codex', accountId: 'work' }, now)).toBeNull();

    accounts.activeCodexAccountId = 'work';
    expect(activeAgentLimit({ agent: 'codex' }, now)).toBeNull();
  });

  it('records nothing for another kind of failure', () => {
    noteAgentLimit({ agent: 'codex' }, 'Codex turn failed', now);
    expect(activeAgentLimit({ agent: 'codex' }, now)).toBeNull();
  });

  it('reads a damaged file as no limits', () => {
    writeFileSync(join(dataDir, 'agent-limits.json'), '{');
    expect(activeAgentLimit({ agent: 'cursor' }, now)).toBeNull();
    noteAgentLimit({ agent: 'cursor' }, LIMIT, now);
    expect(activeAgentLimit({ agent: 'cursor' }, now)).not.toBeNull();
  });
});
