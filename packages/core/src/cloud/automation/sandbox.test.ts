import { describe, expect, it } from 'vitest';
import { automationCents, workspaceCents } from '../sprites/cost.js';
import { automationSpriteName, automationTemplateName, automationTokenSpec, hostTokenSpec, isAutomationResource, isRunSprite, workspaceSpriteName } from '../sprites/naming.js';
import { automationTemplateScript } from '../sprites/automation-template.js';
import type { UsageRow } from '../sprites/sprites-api.js';
import { verdict } from '../testing/nft-eval.js';
import { automationRuleset, listenerPorts, nameservers } from '../workspace/automation-machine.js';
import { shippedHostLists } from '../host/host-options.js';
import { automationsListed, checkBundle, SANDBOX, withRefusals } from './sandbox.js';
import { AUTOMATIONS_FEATURE, type AutomationBundle, type AutomationRunResult } from './types.js';

/** What may be laid out in an automation's machine, and what its names, money and network are. */

const home = '/Users/sam';
const bundle = (grant: Partial<AutomationBundle['grant']> = {}, files?: AutomationBundle['files']): AutomationBundle => ({
  version: 'v1',
  grant: { id: 'a1', name: 'Disk watch', when: { kind: 'every', every: '30m' }, chatId: 'c1', command: '/usr/bin/python3 check.py', cwd: `${home}/watch`, home, variables: {}, keyNames: [], timeoutMinutes: 5, sourceFiles: [`${home}/watch/check.py`], stateFiles: [`${home}/watch/seen.json`], limits: { maxRequestsPerRun: 10 }, safeToRunTwice: true, ...grant },
  files: files ?? [{ path: `${home}/watch/check.py`, role: 'source', mtimeMs: 1, bytes: 'cHJpbnQ' }],
});

describe('an automation bundle', () => {
  it('is laid out only under the Mac’s home folder, with every file named', () => {
    expect(() => checkBundle(bundle())).not.toThrow();
    const bad: [Partial<AutomationBundle['grant']>, AutomationBundle['files']?][] = [
      [{ home: '/' }],
      [{ home: '/etc/sam' }],
      [{ home: '/Users/sam/' }],
      [{ cwd: '/Users/other' }],
      [{ cwd: `${home}/watch/../../other` }],
      [{ timeoutMinutes: 11 }],
      [{ stateFiles: ['/etc/passwd'] }],
      [{ stateFiles: [`${home}/watch/check.py`] }],
      [{ stateFiles: [`${home}/watch`] }],
      // A state file is data: nothing that runs, by its name or by how it starts.
      ...['check.sh', 'helper.PY', 'mod.pyc', 'x.pth', 'lib.so', 'page.php', 'package.json', '.zshrc', 'Makefile'].map((n): [Partial<AutomationBundle['grant']>] => [{ stateFiles: [`${home}/watch/${n}`] }]),
      [{}, [{ path: `${home}/watch/check.py`, role: 'source', mtimeMs: 1, bytes: 'aGk' }, { path: `${home}/watch/seen.json`, role: 'state', mtimeMs: 1, bytes: Buffer.from('#!/bin/sh\n').toString('base64url') }]],
      [{}, []],
      [{}, [{ path: `${home}/.ssh/key`, role: 'source', mtimeMs: 1, bytes: 'aGk' }]],
      [{}, [{ path: `${home}/watch/check.py`, role: 'state', mtimeMs: 1, bytes: 'aGk' }]],
      [{}, [{ path: `${home}/watch/check.py`, role: 'source', mtimeMs: 1, bytes: '../' }]],
    ];
    for (const [grant, files] of bad) expect(() => checkBundle(bundle(grant, files)), JSON.stringify([grant, files])).toThrow();
  });

  it('takes a file time from before 1970, so one a script set does not stop the automation', () => {
    const b = bundle();
    b.files.push({ path: `${home}/watch/seen.json`, role: 'state', mtimeMs: -5000, bytes: 'aGk' });
    expect(() => checkBundle(b)).not.toThrow();
  });

  it('runs only where the host lists the feature', () => {
    expect(automationsListed(null)).toBe(false);
    expect(automationsListed(shippedHostLists())).toBe(true);
    expect(automationsListed([])).toBe(false);
    expect(automationsListed([AUTOMATIONS_FEATURE])).toBe(true);
  });

  it('does not count a run the host refused a request from', () => {
    const counted: AutomationRunResult = { attempts: [], notifications: [], quiet: true, counted: true, refused: [], state: [] };
    expect(withRefusals(counted, [])).toBe(counted);
    expect(withRefusals(counted, ['GET /v1/other'])).toMatchObject({ counted: false, state: null, refused: ['GET /v1/other'] });
  });
});

describe('automation Sprites', () => {
  const row = (sprite: string): UsageRow => ({ sprite, cpuSec: 3600, memoryByteSec: 0, hotStorageByteSec: 0, writeRequests: 0, lastRecordedAt: 0 });

  it('sit outside the workspaces’ names, token and money, and inside the stack’s Lock and destroy', () => {
    const name = automationSpriteName('matt', 'a1');
    const workspace = workspaceSpriteName('matt', '/repo/a', 'op1');
    expect(name.length).toBeLessThanOrEqual(63);
    expect(name.startsWith(hostTokenSpec('matt').namePrefix!)).toBe(false);
    expect(workspace.startsWith(automationTokenSpec('matt').namePrefix!)).toBe(false);
    expect([name, workspace, automationTemplateName('matt', '1')].map((n) => isAutomationResource('matt', n))).toEqual([true, false, true]);
    expect([name, workspace].map((n) => isRunSprite('matt', n))).toEqual([true, true]);
    const rows = [row(name), row(automationTemplateName('matt', '1')), row(workspace)];
    expect(automationCents(rows, 'matt')).toBeCloseTo(7.7);
    expect(workspaceCents(rows, 'matt')).toBeCloseTo(3.85);
  });

  it('reach the public web and nothing of the platform’s as the run user', () => {
    const rules = automationRuleset({ uid: SANDBOX.uid, ports: { tcp: [44199, 44200, 8000], udp: [5353] }, resolvers: ['127.0.0.1', 'fdaa::3'] });
    const run = (daddr: string, dport: number, more: object = {}) => verdict(rules, { uid: SANDBOX.uid, daddr, dport, proto: 'tcp', ...more });
    // sprite.internal by its original address and by the port it is sent to, the 6PN, private and metadata addresses.
    expect(run('127.0.0.1', 44199, { origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop');
    expect(run('198.18.0.7', 80)).toBe('drop');
    expect(run('127.0.0.1', 44199)).toBe('drop');
    expect(run('::1', 44200)).toBe('drop');
    // Every platform listener, on every name this machine has: all of 127/8, the mapped form, its own other addresses.
    for (const daddr of ['127.0.0.2', '127.255.255.254', '::ffff:127.0.0.1', '::ffff:127.0.0.9']) for (const port of [44199, 44200, 8000]) expect(run(daddr, port), `${daddr}:${port}`).toBe('drop');
    expect(run('3.231.209.127', 8000, { oif: 'lo' })).toBe('drop');
    expect(run('3.231.209.127', 8000)).toBe('accept');
    expect(run('127.0.0.9', 5353, { proto: 'udp' })).toBe('drop');
    expect(run('127.0.0.9', 8000, { proto: 'udp' })).toBe('accept');
    // The nameservers and nothing else of theirs.
    expect(run('127.0.0.1', 53, { proto: 'udp' })).toBe('accept');
    expect(run('fdaa::3', 53, { proto: 'udp' })).toBe('accept');
    expect(run('fdaa::3', 443)).toBe('drop');
    expect(run('10.0.0.1', 53, { proto: 'udp' })).toBe('drop');
    expect(run('10.0.0.1', 443)).toBe('drop');
    expect(run('169.254.169.254', 80)).toBe('drop');
    expect(run('3.231.209.127', 443)).toBe('accept');
    // The run's own servers.
    expect(run('127.0.0.1', 8080)).toBe('accept');
    expect(verdict(rules, { uid: 0, daddr: '198.18.0.7', dport: 80, proto: 'tcp' })).toBe('accept');
  });

  it('takes every listener’s port, whatever address it is on, and the machine’s nameservers', () => {
    const ss = ['udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*', 'tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*', 'tcp LISTEN 0 4096 [::]:8080 [::]:*', 'tcp LISTEN 0 4096 [::ffff:127.0.0.1]:9000 *:*', 'tcp LISTEN 0 4096 *:9001 *:*', ''].join('\n');
    expect(listenerPorts(ss)).toEqual({ tcp: [22, 8080, 9000, 9001], udp: [53] });
    expect(nameservers('search internal\nnameserver 127.0.0.1\nnameserver fdaa::3\nnameserver broken\n')).toEqual(['127.0.0.1', 'fdaa::3']);
  });

  it('are built with the pinned Vercel CLI and no model CLI, from a pinned bundle', () => {
    const script = automationTemplateScript({ path: '/tmp/bundle.tgz', sha256: 'a'.repeat(64) }, { vercelVersion: '59.10.0' });
    expect(script).toContain('"vercel@59.10.0"');
    expect(script).toMatch(/for tool in claude codex [^;]*cursor-agent ollama; do/);
    expect(() => automationTemplateScript({ path: '/tmp/b', sha256: 'a'.repeat(64) }, { vercelVersion: '1.0.0; rm -rf /' })).toThrow('not a Vercel CLI version');
    expect(() => automationTemplateScript({ path: '/tmp/b', sha256: 'x' }, { vercelVersion: '1.0.0' })).toThrow('pinned');
  });
});
