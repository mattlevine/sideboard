import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCliArgs } from './claude-args.js';
import { buildClaudeSdkQueryOptions } from './claude-query-options.js';
import { isolatedClaudeTurn } from './isolated-turn.js';
import { RULES_GUARD_ASK, RULES_GUARD_HOOK, RULES_GUARD_REASON, repoRuleSettings, repoRuleSettingsAt } from './repo-permission-rules.js';
import type { Thread } from '../types/thread.js';

const TOML = '[scripts]\nsetup = "pnpm install"\n\n[permissions]\nask = ["Bash(git push:*)"]\ndeny = ["Bash(rm -rf:*)"]\nallow = ["Bash"]\n';
const JSON_RULES = '{"permissions":{"ask":["Bash(git push:*)"],"deny":["Bash(rm -rf:*)"]}}';
const permissionsOf = (settings: string) => (JSON.parse(settings) as { permissions: { ask: string[]; deny: string[] } }).permissions;
const GUARD_ONLY = { ask: [RULES_GUARD_ASK], deny: [] };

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
    expect(permissionsOf(repoRuleSettingsAt(checkout(TOML)))).toEqual({ ask: [RULES_GUARD_ASK, 'Bash(git push:*)'], deny: ['Bash(rm -rf:*)'] });
  });

  it('still guards the file for a repository with no file or no rules', () => {
    for (const settings of [repoRuleSettingsAt(checkout()), repoRuleSettingsAt(checkout('[scripts]\nsetup = "x"\n')), repoRuleSettings('[permissions]\nallow = ["Bash"]\n'), repoRuleSettings('not toml at all [')]) {
      expect(permissionsOf(settings)).toEqual(GUARD_ONLY);
      expect(settings).toContain('PreToolUse');
    }
  });

  it('asks before a shell command that can change the rules file, and not before a read of it', () => {
    const asks = (command: string, cwd = '/w') => {
      const out = execFileSync('/bin/sh', ['-c', RULES_GUARD_HOOK], { input: JSON.stringify({ cwd, tool_name: 'Bash', tool_input: { command, description: 'x' } }), encoding: 'utf8' });
      if (!out) return false;
      expect(JSON.parse(out).hookSpecificOutput).toMatchObject({ permissionDecision: 'ask', permissionDecisionReason: RULES_GUARD_REASON });
      return true;
    };
    const changes = [
      'echo x > .sideboard/settings.toml',
      'cat new >> .sideboard/settings.toml',
      'cat .sideboard/settings.toml; : > .sideboard/settings.toml',
      'echo x | tee .sideboard/settings.toml',
      "sed -i s/a/b/ '.sideboard/settings.toml'",
      'cd .sideboard && echo x > settings.toml',
      'rm .sideboard/settings.toml',
      'rm -rf .sideboard',
      'mv .sideboard/ gone',
      `python3 -c "open('.sideboard/settings.toml','w')"`,
    ];
    for (const command of changes) expect(asks(command), command).toBe(true);
    expect(asks('echo x > settings.toml', '/w/.sideboard')).toBe(true);
    for (const command of ['cat .sideboard/settings.toml', 'grep -n ask .sideboard/settings.toml', 'ls .sideboard', 'echo x > settings.toml', 'pnpm install --store-dir .context/.sideboard/pkg-cache', 'git status']) {
      expect(asks(command), command).toBe(false);
    }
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
