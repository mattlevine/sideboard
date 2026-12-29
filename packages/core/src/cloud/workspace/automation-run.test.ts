import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OSASCRIPT_STAND_IN, RESULT_MARKER, type SandboxRequest } from '../automation/sandbox.js';
import type { AutomationBundle, AutomationFile } from '../automation/types.js';
import { automationMain, runInSandbox, type SandboxMachine } from './automation-run.js';

/**
 * One firing as the automation's machine runs it (docs/system/cloud-automations-sandbox.md):
 * a real script, a real shell, a stand-in machine (this user, temp folders).
 * The Sprite's mounts and firewall are not here (automation-machine.ts).
 */

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const MADE = Date.UTC(2026, 0, 2, 3, 4, 5);

/** A watch that remembers what it has seen, raises a notification when told to, and can crash. */
const SCRIPT = `const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const state = path.join(os.homedir(), 'watch/state/seen.json');
const seen = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : [];
const mode = process.env.MODE || '';
if (mode === 'write-self') {
  try { fs.writeFileSync(__filename, 'changed'); console.log('wrote the script'); }
  catch (e) { console.log('refused: ' + e.code); }
  process.exit(0);
}
if (mode === 'code') { fs.writeFileSync(state, '#!/bin/sh\\necho hi\\n'); console.log('OK'); process.exit(0); }
if (mode === 'old') { fs.utimesSync(state, new Date(-86400000), new Date(-86400000)); console.log('OK'); process.exit(0); }
if (mode === 'link') { fs.rmSync(state); fs.symlinkSync(__filename, state); console.log('OK'); process.exit(0); }
if (mode === 'remove') { fs.rmSync(state); console.log('OK'); process.exit(0); }
fs.writeFileSync(state, JSON.stringify(seen.concat('item')));
if (mode === 'alert') cp.execFileSync('osascript', ['-e', 'display notification "disk almost full"']);
if (mode === 'crash') { console.log('saw ' + seen.length + ' before'); process.exit(1); }
console.log('OK seen=' + seen.length + ' script=' + fs.statSync(__filename).mtimeMs + ' state=' + process.env.STATE_WAS);
`;

function standIn() {
  const root = mkdtempSync(join(tmpdir(), 'sb-auto-run-'));
  roots.push(root);
  const home = join(root, 'home');
  const work = join(root, 'work');
  const bin = join(root, 'bin');
  for (const d of [home, work, bin]) mkdirSync(d);
  writeFileSync(join(bin, 'osascript'), OSASCRIPT_STAND_IN);
  chmodSync(join(bin, 'osascript'), 0o755);
  const notifications = join(work, 'notifications');
  const ended = vi.fn();
  const machine: SandboxMachine = {
    work,
    notifications,
    user: { uid: process.getuid!(), gid: process.getgid!() },
    prefix: '',
    path: `${bin}:/usr/bin:/bin`,
    prepare: () => {
      mkdirSync(join(work, 'store'), { recursive: true });
      writeFileSync(notifications, '');
    },
    endUserProcesses: ended,
    checkHome: () => {},
  };
  return { root, home, machine, ended };
}

const file = (path: string, role: AutomationFile['role'], text: string, mtimeMs = MADE): AutomationFile => ({ path, role, mtimeMs, bytes: Buffer.from(text).toString('base64url') });
const read = (f: AutomationFile) => Buffer.from(f.bytes, 'base64url').toString('utf8');

function bundle(home: string, variables: Record<string, string> = {}): AutomationBundle {
  const script = join(home, 'watch/check.cjs');
  const state = join(home, 'watch/state/seen.json');
  return {
    version: 'v1',
    grant: {
      id: 'a1',
      name: 'Disk watch',
      when: { kind: 'every', every: '30m' },
      chatId: 'c1',
      command: `"${process.execPath}" check.cjs`,
      cwd: join(home, 'watch'),
      home,
      variables,
      keyNames: ['WATCH_TOKEN'],
      timeoutMinutes: 1,
      sourceFiles: [script],
      stateFiles: [state],
      limits: { maxRequestsPerRun: 10 },
      safeToRunTwice: true,
    },
    files: [file(script, 'source', SCRIPT), file(state, 'state', '["first"]')],
  };
}

const run = (s: ReturnType<typeof standIn>, variables: Record<string, string> = {}, env: Record<string, string> = {}) =>
  runInSandbox({ bundle: bundle(s.home, variables), env }, s.machine);

describe('a cloud automation run', () => {
  it('runs the script at the Mac’s paths with `~` the same, and keeps the state with its times', async () => {
    const s = standIn();
    const result = await run(s);
    expect(result).toMatchObject({ quiet: true, counted: true, refused: [], notifications: [] });
    expect(result.attempts).toEqual([{ status: 'exit0', output: expect.stringContaining(`OK seen=1 script=${MADE} `) }]);
    expect(result.state).toHaveLength(1);
    expect(result.state![0]!.path).toBe(join(s.home, 'watch/state/seen.json'));
    expect(JSON.parse(read(result.state![0]!))).toEqual(['first', 'item']);
    // Whole milliseconds: the host's store takes no others.
    expect(Number.isSafeInteger(result.state![0]!.mtimeMs)).toBe(true);
    expect(result.state![0]!.mtimeMs).toBeGreaterThan(MADE);
    expect(s.ended).toHaveBeenCalledTimes(1);
  });

  it('hands back a state file the run did not touch with the time it arrived with', async () => {
    const s = standIn();
    const b = bundle(s.home);
    b.grant.command = '/bin/echo OK';
    const result = await runInSandbox({ bundle: b, env: {} }, s.machine);
    expect(result.state).toEqual([b.files[1]]);
  });

  it('a recorded notification makes the run loud, and placeholders are kept out of it', async () => {
    const s = standIn();
    const result = await run(s, { MODE: 'alert' }, { WATCH_TOKEN: 'placeholder' });
    expect(result.quiet).toBe(false);
    expect(result.counted).toBe(true);
    expect(result.notifications).toEqual(['-e display notification "disk almost full"']);
  });

  it('refuses a write to the script', async () => {
    const s = standIn();
    const result = await run(s, { MODE: 'write-self' });
    expect(result.attempts[0]!.output).toContain('refused: EACCES');
    expect(readFileSync(join(s.home, 'watch/check.cjs'), 'utf8')).toBe(SCRIPT);
  });

  it('tries a crash again from the state it had, and hands no state back', async () => {
    const s = standIn();
    const result = await run(s, { MODE: 'crash' });
    expect(result.attempts.map((a) => [a.status, a.output.trim()])).toEqual([
      ['exit1', 'saw 1 before'],
      ['exit1', 'saw 1 before'],
    ]);
    expect(result).toMatchObject({ counted: false, quiet: false, state: null });
    expect(s.ended).toHaveBeenCalledTimes(2);
  });

  it('does not read a state file through a link the run left, and says so', async () => {
    const s = standIn();
    const result = await run(s, { MODE: 'link' });
    expect(result.state).toBeNull();
    expect(result.quiet).toBe(false);
    expect(result.attempts.at(-1)!.output).toContain('The state files were not kept');
  });

  it('keeps no state when the run removed a state file, and says so', async () => {
    const result = await run(standIn(), { MODE: 'remove' });
    expect(result).toMatchObject({ state: null, quiet: false, counted: true });
    expect(result.attempts.at(-1)!.output).toContain('The state files were not kept: the run removed ');
  });

  it('keeps no state the run turned into a script', async () => {
    const result = await run(standIn(), { MODE: 'code' });
    expect(result).toMatchObject({ state: null, quiet: false, counted: true });
    expect(result.attempts.at(-1)!.output).toContain('A state file cannot be a script');
  });

  it('reads a time before 1970 as 1970, going in and coming out', async () => {
    const s = standIn();
    expect((await run(s, { MODE: 'old' })).state![0]!.mtimeMs).toBe(0);
    const again = standIn();
    const b = bundle(again.home);
    b.grant.command = '/bin/echo OK';
    b.files[1]!.mtimeMs = -86_400_000;
    expect((await runInSandbox({ bundle: b, env: {} }, again.machine)).state![0]!.mtimeMs).toBe(0);
  });

  it('answers on one marked line, with the request gone before the command runs', async () => {
    const s = standIn();
    const request: SandboxRequest = { bundle: bundle(s.home), env: {} };
    request.bundle.grant.command = `/bin/sh -c 'test ! -e "${s.root}/request.json" && echo OK'`;
    writeFileSync(join(s.root, 'request.json'), JSON.stringify(request));
    let out = '';
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((out += String(chunk)), true));
    try {
      await automationMain([join(s.root, 'request.json')], undefined, s.machine);
    } finally {
      write.mockRestore();
    }
    const line = out.split('\n').find((l) => l.startsWith(RESULT_MARKER))!;
    expect(JSON.parse(line.slice(RESULT_MARKER.length))).toMatchObject({ ok: true, result: { quiet: true, counted: true } });
  });

  it('keeps the proxy seam up for the run only', async () => {
    const s = standIn();
    const close = vi.fn();
    const result = await runInSandbox({ bundle: bundle(s.home), env: {} }, s.machine, async (env) => ({ env: { ...env, STATE_WAS: 'proxied' }, close }));
    expect(result.attempts[0]!.output).toContain('state=proxied');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('the stand-in takes a script piped to it', () => {
    const s = standIn();
    s.machine.prepare({} as never);
    execFileSync(join(s.root, 'bin/osascript'), [], { input: 'display notification "piped"', env: { ...process.env, SIDEBOARD_NOTIFY_FILE: s.machine.notifications } });
    const line = readFileSync(s.machine.notifications, 'utf8').trim();
    expect(Buffer.from(line, 'base64').toString().trim()).toBe('display notification "piped"');
  });
});
