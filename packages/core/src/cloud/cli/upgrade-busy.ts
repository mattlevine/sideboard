import type { CloudCliDeps } from './deploy.js';

/**
 * What a restart of the cloud host would interrupt, read from the host's own disk so it works on whatever release
 * the host runs: the newest `turn` entry of each chat in the journal, for workspaces whose machine is awake, and
 * workspaces still being created. Titles and counts only; nothing is changed.
 */
export type BusyWork = { title: string; turns: number; creating: boolean };

/** Run with `node -e`; argument: the host's data directory. No argument may pass 8 KiB (the Sprites exec limit). */
export const BUSY_SCRIPT = `const fs = require('fs');
const dir = process.argv[1];
const read = (name) => { try { return fs.readFileSync(dir + '/' + name, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const last = new Map();
for (const line of read('journal.jsonl').split('\\n')) {
  let e;
  try { e = JSON.parse(line); } catch { continue; }
  if (e.kind === 'turn' && e.body) last.set(e.body.workspace + '/' + e.body.chatId, e.body);
}
const awake = ['starting', 'started', 'stopping'];
const out = [];
for (const row of JSON.parse(read('workspaces.json') || '[]')) {
  const turns = awake.includes(row.state) ? [...last.values()].filter((t) => t.workspace === row.workspaceId && (t.state === 'running' || t.state === 'stopping')).length : 0;
  if (turns || row.state === 'creating') out.push({ title: String(row.title || row.workspaceId).slice(0, 80), turns, creating: row.state === 'creating' });
}
process.stdout.write(JSON.stringify(out));
`;

export async function busyCloudWork(deps: CloudCliDeps, app: string, machineId: string): Promise<BusyWork[]> {
  const r = await deps.fly.exec(app, machineId, ['/usr/local/bin/node', '-e', BUSY_SCRIPT, '/data']);
  if (r.exitCode !== 0) throw new Error(r.stderr.trim().slice(-200) || `exit ${r.exitCode}`);
  return JSON.parse(r.stdout) as BusyWork[];
}

export function busyText(busy: BusyWork[]): string {
  const turns = busy.reduce((n, w) => n + w.turns, 0);
  const creating = busy.filter((w) => w.creating).length;
  const parts = [
    ...(turns ? [`${turns} cloud turn${turns === 1 ? ' is' : 's are'} running (${busy.filter((w) => w.turns).map((w) => `“${w.title}”`).join(', ')}).`] : []),
    ...(creating ? [`${creating} cloud workspace${creating === 1 ? ' is' : 's are'} still being made.`] : []),
  ];
  return parts.join(' ');
}
