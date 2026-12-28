import { execa } from 'execa';
import { ensureAgentPath } from '../agents/path.js';
import { mgit } from '../mirror/git.js';
import type { GitIdentity } from './mirror-wire.js';

/**
 * The person's git name and email, carried to a cloud checkout so commits
 * there are authored as they would be on the Mac
 * (docs/system/self-hosted-cloud.md §25.3). Never guessed, and never logged.
 */

const value = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v) ? v : undefined);

/** What came over the wire, kept to the two strings a git config can hold. */
export function gitIdentity(raw: unknown): GitIdentity {
  const given = (raw ?? {}) as Record<string, unknown>;
  const name = value(given.name);
  const email = value(given.email);
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}

/**
 * What git commits with in this checkout on this Mac: the repo's config over
 * the person's and the system's. Not through `mgit`, which reads neither of
 * those. With an email configured and no name, git there uses the account's
 * full name, so that one goes too; an email git would guess from the machine's
 * name never does. Null when the config cannot be read, which is not the same
 * as none set.
 */
export async function readGitIdentity(checkout: string): Promise<GitIdentity | null> {
  ensureAgentPath();
  // A parent's GIT_DIR or GIT_AUTHOR_NAME must not answer for the person.
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL']) delete env[key];
  const git = (...args: string[]) => execa('git', args, { cwd: checkout, env, extendEnv: false, reject: false });
  const got = await git('config', '--null', '--get-regexp', '^user\\.(name|email)$');
  // 1: neither is set.
  if (got.exitCode !== 0 && got.exitCode !== 1) return null;
  // `key\nvalue` records; a later one wins, as in git.
  const set = new Map(got.stdout.split('\0').map((record) => [record.split('\n', 1)[0]!, record.slice(record.indexOf('\n') + 1)] as const));
  const identity = gitIdentity({ name: set.get('user.name'), email: set.get('user.email') });
  if (identity.name || !identity.email) return identity;
  // `Name <email> time zone`; git refuses where it may not take the account's name (`user.useConfigOnly`), or has none.
  const ident = await git('var', 'GIT_AUTHOR_IDENT');
  return ident.exitCode === 0 ? gitIdentity({ ...identity, name: ident.stdout.split(' <', 1)[0] }) : identity;
}

/** For the note to the agent that goes on: what this Mac has none of. Null when it has both. */
export function missingIdentity(identity: GitIdentity): string | null {
  const missing = [...(identity.name ? [] : ['user.name']), ...(identity.email ? [] : ['user.email'])];
  return missing.length ? `git ${missing.join(' and ')} (your Mac has none set for this repository: ask the person before setting one, and do not take it from earlier commits)` : null;
}

/** What a cloud checkout's config holds for it; `undefined` is a key it must not have. With one missing, git there may not make one up. */
export function identityConfig(identity: GitIdentity): [string, string | undefined][] {
  return [
    ['user.name', identity.name],
    ['user.email', identity.email],
    ['user.useConfigOnly', identity.name && identity.email ? undefined : 'true'],
  ];
}

/**
 * Into the cloud checkout's own config, as uid `agent`. What the Mac does not
 * have is taken out: a reused checkout holds an earlier takeover's.
 */
export async function writeGitIdentity(checkoutDir: string, identity: GitIdentity): Promise<boolean> {
  for (const [key, held] of identityConfig(identity)) {
    const args = held === undefined ? ['--unset-all', key] : ['--replace-all', key, held];
    const done = await mgit({ gitDir: '' }, ['config', '--local', ...args], { cwd: checkoutDir, reject: false });
    // 5: there was none to take out.
    if (done.exitCode !== 0 && !(held === undefined && done.exitCode === 5)) return false;
  }
  return true;
}
