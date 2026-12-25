import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * A repository's own permission rules for agents (docs/system/safety.md):
 * `[permissions] ask` and `deny` in `.sideboard/settings.toml`, in Claude's rule
 * syntax. A local chat and a cloud one read the same file in their checkout and
 * pass it to Claude the same way. Only rules that narrow are read: there is no
 * `allow`, so a committed file cannot widen what an agent may do.
 */

export const REPO_RULES_PATH = '.sideboard/settings.toml';
export const REPO_RULES_MAX_BYTES = 256 * 1024;
const MAX_RULES = 200;
const MAX_RULE_CHARS = 500;

/** Rules that cannot be read stop the turn, rather than running it without them. */
export const repoRulesError = (why: string) => new Error(`Could not read the permission rules in ${REPO_RULES_PATH}: ${why}. Fix the file to start a turn.`);

function ruleList(permissions: Record<string, unknown>, key: 'ask' | 'deny'): string[] {
  const list = permissions[key];
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every((r) => typeof r === 'string' && r.trim() && r.length <= MAX_RULE_CHARS) || list.length > MAX_RULES) {
    throw repoRulesError(`permissions.${key} must be a list of at most ${MAX_RULES} rules`);
  }
  return list as string[];
}

/** The file's rules as Claude's `--settings` JSON; undefined when it has none. */
export function repoRuleSettings(toml: string): string | undefined {
  let data: Record<string, unknown>;
  try {
    data = parseToml(toml) as Record<string, unknown>;
  } catch {
    // A file that never mentions permissions has none to lose; the rest of Sideboard reports the syntax.
    if (!/permissions/i.test(toml)) return undefined;
    throw repoRulesError('it is not valid TOML');
  }
  const permissions = data.permissions;
  if (permissions === undefined) return undefined;
  if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) throw repoRulesError('[permissions] must be a table');
  const ask = ruleList(permissions as Record<string, unknown>, 'ask');
  const deny = ruleList(permissions as Record<string, unknown>, 'deny');
  return ask.length || deny.length ? JSON.stringify({ permissions: { ask, deny } }) : undefined;
}

/** For a checkout this process may read (a local chat). A cloud workspace reads it as the agent (cloud/workspace/repo-rules.ts). */
export function repoRuleSettingsAt(checkout: string): string | undefined {
  const path = join(checkout, REPO_RULES_PATH);
  if (!existsSync(path)) return undefined;
  const info = statSync(path);
  if (!info.isFile() || info.size > REPO_RULES_MAX_BYTES) throw repoRulesError('it is not a file of a sensible size');
  return repoRuleSettings(readFileSync(path, 'utf8'));
}
