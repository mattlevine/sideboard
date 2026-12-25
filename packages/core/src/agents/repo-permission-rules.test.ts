import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCliArgs } from './claude-args.js';
import { buildClaudeSdkQueryOptions } from './claude-query-options.js';
import { isolatedClaudeTurn } from './isolated-turn.js';
import { repoRuleSettings, repoRuleSettingsAt } from './repo-permission-rules.js';
import type { Thread } from '../types/thread.js';

const TOML = '[scripts]\nsetup = "pnpm install"\n\n[permissions]\nask = ["Bash(git push:*)"]\ndeny = ["Bash(rm -rf:*)"]\nallow = ["Bash"]\n';
const JSON_RULES = '{"permissions":{"ask":["Bash(git push:*)"],"deny":["Bash(rm -rf:*)"]}}';

const dirs: string[] = [];
const checkout = (toml?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'repo-rules-'));
  dirs.push(dir);
  if (toml !== undefined) {
    mkdirSync(join(dir, '.sideboard'));
    writeFileSync(join(dir, '.sideboard', 'settings.toml'), toml);
  }
  return dir;
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('repository permission rules (.sideboard/settings.toml)', () => {
  it('passes ask and deny to Claude, and never an allow', () => {
    expect(repoRuleSettingsAt(checkout(TOML))).toBe(JSON_RULES);
  });

  it('says nothing for a repository with no file or no rules', () => {
    expect(repoRuleSettingsAt(checkout())).toBeUndefined();
    expect(repoRuleSettingsAt(checkout('[scripts]\nsetup = "x"\n'))).toBeUndefined();
    expect(repoRuleSettings('[permissions]\nallow = ["Bash"]\n')).toBeUndefined();
    expect(repoRuleSettings('not toml at all [')).toBeUndefined();
  });

  it('refuses rules it cannot read, rather than dropping them', () => {
    for (const bad of ['[permissions]\ndeny = "Bash"\n', '[permissions]\ndeny = [1]\n', 'permissions = 3\n', '[permissions]\ndeny = [\n']) {
      expect(() => repoRuleSettings(bad)).toThrow('Could not read the permission rules in .sideboard/settings.toml');
    }
  });

  it('reaches every Claude launch as the same --settings: the CLI, the SDK and a cloud turn', () => {
    const base = { promptText: 'hi', useStdin: false, mode: 'acceptEdits', systemPrompt: undefined, mcpArgs: [], chrome: false, allowedTools: [], model: null, effort: 'high' as const, sessionId: null };
    const cli = claudeCliArgs({ ...base, settings: JSON_RULES });
    expect(cli[cli.indexOf('--settings') + 1]).toBe(JSON_RULES);
    expect(claudeCliArgs(base)).not.toContain('--settings');

    const sdk = buildClaudeSdkQueryOptions({ cwd: '/w', claudePath: 'claude', permissionMode: 'acceptEdits', allowedTools: [], settings: JSON_RULES }, {}, new AbortController());
    expect((sdk.extraArgs as Record<string, string>).settings).toBe(JSON_RULES);

    const thread = { agent: 'claude', sessionId: null, worktreePath: '/w', autonomy: 'full', messages: [] } as unknown as Thread;
    const cloud = isolatedClaudeTurn(thread, { prompt: 'hi' }, { mcpArgs: [], mcpNames: [], env: {}, writableRoots: [], settings: JSON_RULES });
    expect(cloud.args[cloud.args.indexOf('--settings') + 1]).toBe(JSON_RULES);
  });
});
