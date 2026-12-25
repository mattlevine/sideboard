import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_RULES_MAX_BYTES, REPO_RULES_PATH, repoRuleSettings, repoRulesError } from '../../agents/repo-permission-rules.js';
import type { AgentSpawner } from './agent-spawner.js';

/** A file the agent put in the way (a pipe, a device) must not hold the turn for good. */
const READ_MS = 10_000;

/**
 * The checkout's permission rules in a cloud workspace
 * (docs/system/self-hosted-cloud.md §26.1, F2). The runner reads nothing in the
 * checkout itself, which is the agent's: the file is read by a process running
 * as `agent`, so a link to something only the host can read gives nothing.
 */
export async function cloudRepoRules(spawner: AgentSpawner, checkoutDir: string, env: Record<string, string>): Promise<string | undefined> {
  if (!existsSync(join(checkoutDir, REPO_RULES_PATH))) return undefined;
  const proc = spawner.spawn({ argv: ['/bin/cat', '--', REPO_RULES_PATH], env, cwd: checkoutDir });
  const chunks: Buffer[] = [];
  let size = 0;
  let over = false;
  proc.stdout.on('data', (chunk: Buffer | string) => {
    size += chunk.length;
    if (size <= REPO_RULES_MAX_BYTES) chunks.push(Buffer.from(chunk));
    else if (!over) {
      over = true;
      proc.kill('SIGKILL');
    }
  });
  proc.stderr.resume();
  const read = new Promise<void>((resolve) => void proc.stdout.once('end', resolve).once('close', resolve).once('error', () => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([
    Promise.all([proc.exit, read]).then(([exit]) => exit),
    new Promise<'slow'>((resolve) => (timer = setTimeout(() => resolve('slow'), READ_MS))),
  ]);
  clearTimeout(timer);
  if (code === 'slow') proc.kill('SIGKILL');
  if (over || code !== 0) throw repoRulesError('it is not a file of a sensible size that the agent can read');
  return repoRuleSettings(Buffer.concat(chunks).toString('utf8'));
}
