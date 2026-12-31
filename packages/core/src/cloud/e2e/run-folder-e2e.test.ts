import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rigBundle, rigFile } from '../testing/run-folder-rig.js';
import type { CollectedRun, RunJob, RunPlace } from '../workspace/run-folder-root.js';
import type { RunCommandRecord, RunBundle } from '../workspace/run-folder-wire.js';
import { RUN_FOLDER_COMMAND } from '../workspace/wire.js';

/**
 * A run's files in a real Linux machine
 * (docs/system/cloud-automations-prompts.md): the workspace image's own users
 * and sudo rule, root's helper, real mounts and the real tracer. All made-up.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_WS_IMAGE=sideboard-workspace:dev \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/run-folder-e2e.test.ts
 *
 * Docker cannot show the Sprite's kernel or its services: mounts, `strace` and
 * the two sudo rules there are checked on a real Sprite only.
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_WS_IMAGE || 'sideboard-workspace:dev';
const NAME = `sbrun-${randomBytes(4).toString('hex')}`;
const HOME = '/Users/alex';
const PROJECT = `${HOME}/code/widgets`;
const NOTES = `${HOME}/notes/how-to.md`;
const SEEN = `${PROJECT}/data/seen.json`;
const SCRIPT = `${PROJECT}/scripts/count.sh`;

function docker(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
    child.stdin?.end(input ?? '');
  });
}

async function must(args: string[]): Promise<string> {
  const r = await docker(args);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 4).join(' ')}: ${(r.stderr || r.stdout).slice(-800)}`);
  return r.stdout.trim();
}

const asRoot = (script: string) => must(['exec', '-u', 'root', NAME, 'sh', '-euc', script]);
const agentRun = (script: string, prefix: string[] = []) => docker(['exec', '-u', 'agent', '-e', `HOME=${HOME}`, '-w', PROJECT, NAME, ...prefix, 'sh', '-c', script]);

/** As the workspace host does it: uid `sideboard`, the one sudo rule, the job on stdin. */
async function job<T>(work: RunJob): Promise<T> {
  const r = await docker(['exec', '-i', '-u', 'sideboard', NAME, 'sudo', '-n', '--', ...RUN_FOLDER_COMMAND], JSON.stringify(work));
  const answer = JSON.parse(r.stdout.trim().split('\n').at(-1) || '{}') as { ok?: boolean; error?: string } & T;
  if (!answer.ok) throw new Error(`${work.op}: ${answer.error ?? r.stderr}`);
  return answer;
}

const lay = async (bundle: RunBundle) => (await job<{ place: RunPlace }>({ op: 'lay', bundle: JSON.stringify(bundle), macPath: PROJECT })).place;
const collect = async () => (await job<{ collected: CollectedRun }>({ op: 'collect', counted: true, end: true })).collected;

describe.runIf(RUN)('a run’s files in the workspace image', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    // Root in the machine mounts; in Docker that takes the capability.
    await must(['run', '-d', '--name', NAME, '--privileged', '--entrypoint', 'sleep', IMAGE, 'infinity']);
    // What the supervisor and the clone leave: the checkout the agent's, linked at its Mac path.
    await asRoot(`mkdir -p /work/.sideboard /work/checkout /work/home && chown agent:agent /work/checkout /work/home && chmod 0755 /work/.sideboard
      mkdir -p ${HOME}/code && ln -s /work/checkout ${PROJECT}`);
    await must(['exec', '-u', 'agent', '-w', '/work/checkout', '-e', 'HOME=/work/home', NAME, 'sh', '-euc', `git init -q -b main && mkdir scripts && echo 'echo theirs' > scripts/count.sh && echo readme > readme.txt && git add -A && git -c user.name=T -c user.email=t@example.com commit -qm one`]);
  }, 300_000);

  afterAll(async () => {
    await docker(['rm', '-f', NAME]);
  });

  it('lays them out for the agent: the Mac’s paths and ~, source it cannot change, state it can', async () => {
    await job({ op: 'clear' });
    const place = await lay(rigBundle([rigFile(NOTES, 'be brief\n'), rigFile(SCRIPT, '#!/bin/sh\necho counted\n'), rigFile(SEEN, '[1]', 'state')]));
    expect(place).toMatchObject({ home: HOME, cwd: PROJECT, state: [SEEN] });
    expect(place.tracer[0]).toBe('/usr/bin/strace');

    expect(await agentRun('pwd && cat ~/notes/how-to.md && ./scripts/count.sh && cat data/seen.json && git status --porcelain')).toMatchObject({ code: 0, stdout: expect.stringContaining(`${PROJECT}\nbe brief\ncounted\n[1]`) });
    for (const change of [
      'echo no > ~/notes/how-to.md',
      'rm -f ~/notes/how-to.md',
      'mv ~/notes/how-to.md ~/notes/other',
      'chmod u+w ~/notes/how-to.md',
      'mv ~/notes ~/notes2',
      'echo no > scripts/count.sh',
      'mv scripts scripts2',
      `mv ${HOME}/code ${HOME}/code2`,
      'echo no > /work/.sideboard/run/home/notes/how-to.md',
      'echo {} > /work/.sideboard/run/run.json',
    ]) {
      expect((await agentRun(change)).code, change).not.toBe(0);
    }
    // Written whole and renamed into place, as an agent writes a file; and new files beside what it was given.
    expect((await agentRun('echo "[1,2]" > data/seen.tmp && mv data/seen.tmp data/seen.json && echo x > ~/notes/new.txt')).code).toBe(0);

    // What an unattended turn's programs ask for and do not find, by any spelling.
    const traced = await agentRun(`cat nothing.txt; cat ~/notes/gone.csv; python3 -c 'open("data/also-gone.csv")'; node -e 'require("fs").readFileSync(process.env.HOME+"/lists/node-gone.txt")'`, place.tracer);
    expect(traced.stderr).toContain('nothing.txt');
    const got = await collect();
    expect(got.state).toEqual([{ path: SEEN, role: 'state', mtimeMs: expect.any(Number), bytes: Buffer.from('[1,2]\n').toString('base64url') }]);
    expect(got.missing).toEqual(expect.arrayContaining([`${PROJECT}/nothing.txt`, `${HOME}/notes/gone.csv`, `${PROJECT}/data/also-gone.csv`, `${HOME}/lists/node-gone.txt`]));
    expect(got.missing.filter((p) => !p.startsWith(HOME))).toEqual([]);
  });

  it('keeps them through a restart of the machine', async () => {
    await must(['restart', '-t', '0', NAME]);
    // The mount is gone with the restart; the host asks for it before the next turn.
    expect((await agentRun('cat ~/notes/how-to.md')).code).not.toBe(0);
    await job({ op: 'mount' });
    expect((await agentRun('cat ~/notes/how-to.md && cat data/seen.json')).stdout).toBe('be brief\n[1,2]\n');
  });

  it('gives the checkout back for the reset and starts the next run’s home empty', async () => {
    await agentRun('echo planted > ~/.profile; mkdir -p ~/.claude/projects/p && echo said > ~/.claude/projects/p/s.jsonl; (sleep 300 >/dev/null 2>&1 &)');
    // What setup's tools would obey in the volume's home, and what was left in a folder anyone writes.
    await must(['exec', '-u', 'agent', NAME, 'sh', '-euc', 'echo planted > /work/home/.profile; mkdir -p /work/home/.config/pnpm && echo planted > /work/home/.config/pnpm/rc; chmod 500 /work/home/.config/pnpm /work/home/.config /work/home; mkdir /tmp/planted']);
    const cleared = await job<{ laid: string[] }>({ op: 'clear' });
    expect(cleared.laid.sort()).toEqual(['data/seen.json', 'scripts/count.sh']);
    // Ended: what is left of it here is a zombie, as this container's first process reaps nothing (the image's is tini).
    expect(await asRoot("ps -o stat=,args= -u agent | grep -v '^Z' | grep sleep || true")).toBe('');
    // Every folder and file of the checkout can be changed by its user again.
    await must(['exec', '-u', 'agent', '-w', '/work/checkout', NAME, 'sh', '-euc', 'echo back > scripts/count.sh && mv scripts scripts2 && mv scripts2 scripts && rm data/seen.json']);
    const place = await lay(rigBundle([], {}, 'r2'));
    expect(await asRoot('ls -d /work/home/.profile /work/home/.config/pnpm /tmp/planted 2>/dev/null || true')).toBe('');
    expect(await agentRun('test ! -e ~/.profile && cat ~/.claude/projects/p/s.jsonl')).toMatchObject({ code: 0, stdout: 'said\n' });
    expect(place.run).toBe('r2');
  });

  it('runs the approved command as its own user, which owns the state', async () => {
    await job({ op: 'clear' });
    const tool = `${PROJECT}/tool.sh`;
    const script = 'id -un\ncat ~/notes/how-to.md\ncat ~/notes/none.txt\nprintf 2 > data/seen.json\nosascript -e "two new"\n';
    await lay(rigBundle([rigFile(NOTES, 'be brief\n'), rigFile(tool, script), rigFile(SEEN, '1', 'state')], { command: { command: '/bin/sh tool.sh', cwd: PROJECT, timeoutMinutes: 1 } }, 'r3'));
    // A caller's LD_PRELOAD would be loaded into the tracer, which root starts.
    const { command } = await job<{ command: RunCommandRecord }>({ op: 'command', env: { LD_PRELOAD: '/tmp/made-up.so' } });
    expect(command).toMatchObject({ counted: true, quiet: false, attempts: [{ status: 'exit0' }] });
    expect(command.attempts[0]!.output).toContain('sideboard-run\nbe brief\n');
    expect(command.attempts[0]!.output).toContain('two new');
    expect(command.attempts[0]!.output).not.toContain('made-up.so');
    expect(await asRoot(`stat -c %U ${SEEN}`)).toBe('sideboard-run');
    expect((await agentRun('echo 3 > data/seen.json')).code).not.toBe(0);
    expect((await agentRun('cat data/seen.json')).stdout).toBe('2');
    const got = await collect();
    expect(got.state).toEqual([expect.objectContaining({ path: SEEN, bytes: Buffer.from('2').toString('base64url') })]);
    expect(got.missing).toContain(`${HOME}/notes/none.txt`);
  });

  it('is root’s only through the one rule', async () => {
    expect((await docker(['exec', '-u', 'sideboard', NAME, 'sudo', '-n', '--', 'id'])).code).not.toBe(0);
    expect((await docker(['exec', '-u', 'sideboard', NAME, 'sudo', '-n', '--', ...RUN_FOLDER_COMMAND, 'extra'])).code).not.toBe(0);
    expect((await docker(['exec', '-i', '-u', 'agent', NAME, 'sudo', '-n', '--', ...RUN_FOLDER_COMMAND], '{"op":"clear"}')).code).not.toBe(0);
  });
});
