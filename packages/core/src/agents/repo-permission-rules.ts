import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';

/**
 * A repository's own permission rules for agents (docs/system/safety.md):
 * `[permissions] ask` and `deny` in `.sideboard/settings.toml`, in Claude's rule
 * syntax. A local chat and a cloud one read the same file in their checkout and
 * pass it to Claude the same way. Only rules that narrow are read: there is no
 * `allow`, so a committed file cannot widen what an agent may do.
 *
 * Every Claude turn also asks before the file itself is changed, with or without
 * rules in it, so an agent cannot drop them for its next turn.
 */

export const REPO_RULES_PATH = '.sideboard/settings.toml';
export const REPO_RULES_MAX_BYTES = 256 * 1024;
const MAX_RULES = 200;
const MAX_RULE_CHARS = 500;

export const RULES_GUARD_REASON = `This can change the permission rules in ${REPO_RULES_PATH}`;
/** Covers Claude's own file tools, in any checkout. */
export const RULES_GUARD_ASK = `Edit(//**/${REPO_RULES_PATH})`;

/**
 * Covers the shell, which ask rules do not: a redirect is not part of the command
 * they match. It asks when a command names the file, or removes or moves its
 * folder; a plain read is let through. A command written to hide the path (a
 * script, a glob) gets past it.
 */
export const RULES_GUARD_HOOK = [
  String.raw`i=$(cat); has() { printf '%s' "$i" | grep -Eq "$1"; }`,
  String.raw`if has '"command": *"(cat|head|tail|grep|rg|ls|wc) [^>|;&$\"\`]*"'; then exit 0; fi`,
  String.raw`if { has '\.sideboard' && has 'settings\.toml'; } || has '(^|[^[:alnum:]_-])(rm|mv) [^;&|]*\.sideboard/?([[:space:];&|\"]|$)'; then ` +
    `printf '%s' '${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: RULES_GUARD_REASON } })}'; fi`,
].join('; ');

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

/** A Claude turn's `--settings` JSON: the guard on the rules file, then the file's own rules. */
export function repoRuleSettings(toml = ''): string {
  const { ask, deny } = fileRules(toml);
  return JSON.stringify({
    permissions: { ask: [RULES_GUARD_ASK, ...ask], deny },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: RULES_GUARD_HOOK }] }] },
  });
}

function fileRules(toml: string): { ask: string[]; deny: string[] } {
  const none = { ask: [], deny: [] };
  let data: Record<string, unknown>;
  try {
    data = parseToml(toml) as Record<string, unknown>;
  } catch {
    // A file that never mentions permissions has none to lose; the rest of Sideboard reports the syntax.
    if (!/permissions/i.test(toml)) return none;
    throw repoRulesError('it is not valid TOML');
  }
  const permissions = data.permissions;
  if (permissions === undefined) return none;
  if (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions)) throw repoRulesError('[permissions] must be a table');
  return { ask: ruleList(permissions as Record<string, unknown>, 'ask'), deny: ruleList(permissions as Record<string, unknown>, 'deny') };
}

/** For a checkout this process may read (a local chat). A cloud workspace reads it as the agent (cloud/workspace/repo-rules.ts). */
export function repoRuleSettingsAt(checkout: string): string {
  const path = join(checkout, REPO_RULES_PATH);
  if (!existsSync(path)) return repoRuleSettings();
  const info = statSync(path);
  if (!info.isFile() || info.size > REPO_RULES_MAX_BYTES) throw repoRulesError('it is not a file of a sensible size');
  return repoRuleSettings(readFileSync(path, 'utf8'));
}
