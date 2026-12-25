import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Machine } from './resume-rig.js';

/**
 * What it takes to make Claude Code write the records of a signed-in session
 * with no real account (docs/system/self-hosted-cloud.md §25.2): a stored
 * login the CLI finds in its config directory (fake tokens, which only the
 * fake model server accepts) and a `gh` on PATH that prints a pull request URL.
 */

export const FAKE_ACCOUNT = '11111111-1111-4111-8111-111111111111';
export const FAKE_ORG = '22222222-2222-4222-8222-222222222222';

/**
 * Store a login on `machine`, as `/login` leaves one: credentials in the config directory (`.credentials.json`;
 * the Mac keeps them in the Keychain, which a machine with its own HOME does not reach) and the account in `.claude.json`.
 * A turn on this machine must not pass `ANTHROPIC_API_KEY`, which wins over a stored login.
 */
export async function signIn(machine: Machine, accountUuid: string = FAKE_ACCOUNT): Promise<void> {
  await writeFile(
    join(machine.claudeHome, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-fake-access', refreshToken: 'sk-ant-fake-refresh', expiresAt: Date.now() + 30 * 86_400_000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } }),
    { mode: 0o600 },
  );
  const config = JSON.stringify({
    oauthAccount: { accountUuid, emailAddress: 'fake@example.invalid', organizationUuid: FAKE_ORG, displayName: 'Fake', organizationRole: 'admin', hasExtraUsageEnabled: false },
    hasCompletedOnboarding: true,
  });
  await writeFile(join(machine.claudeHome, '.claude.json'), config);
  await writeFile(join(machine.home, '.claude.json'), config);
}

/** A folder with a `gh` that prints a pull request URL (and notes each call in `calls.log` beside it), to put on PATH: `gh pr create` in a session is what makes Claude write a `pr-link`. */
export async function ghStub(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const gh = join(dir, 'gh');
  await writeFile(gh, '#!/bin/sh\necho "$@" >> "$(dirname "$0")/calls.log"\necho "https://github.com/example/fake-repo/pull/123"\n');
  await chmod(gh, 0o755);
  return dir;
}

/** What was run as `gh` from the stub folder `dir`: one line of arguments per call. */
export async function ghCalls(dir: string): Promise<string[]> {
  return (await readFile(join(dir, 'calls.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
}
