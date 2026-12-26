import { join } from 'node:path';
import type { AgentSpawner } from './agent-spawner.js';

/**
 * Codex's `auth.json` in a workspace (docs/system/self-hosted-cloud.md §22.3,
 * slice SL3). The file is on the creds tmpfs, so a stopped or snapshotted disk
 * holds none; Codex finds it through a link in its home, whose sessions stay on
 * disk for resume. It is written by the agent's user, with the content on
 * stdin: never an argument or an environment value.
 */

const WRITE = 'umask 077; home="${CODEX_HOME:-$HOME/.codex}"; mkdir -p "$1" "$home" && cat > "$1/auth.json.new" && mv -f "$1/auth.json.new" "$1/auth.json" && ln -sfn "$1/auth.json" "$home/auth.json"';
const REMOVE = 'rm -f "$1/auth.json" "$1/auth.json.new"';

/** Writes queue behind each other, so one that hangs is ended rather than holding the rest. */
const TIMEOUT_MS = 15_000;

export async function setCodexAuthFile(as: { spawner: AgentSpawner; env: Record<string, string>; credsDir: string }, auth: string | null): Promise<void> {
  const proc = as.spawner.spawn({
    argv: ['/bin/sh', '-c', auth === null ? REMOVE : WRITE, 'sh', join(as.credsDir, 'codex')],
    env: as.env,
    cwd: '/',
    ...(auth === null ? {} : { stdin: auth }),
  });
  proc.stdout.resume();
  proc.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), TIMEOUT_MS)));
  const code = await Promise.race([proc.exit, late]);
  clearTimeout(timer);
  if (code === null) proc.kill();
  if (code !== 0) throw new Error(`could not ${auth === null ? 'remove' : 'write'} the ChatGPT sign-in in this workspace`);
}
