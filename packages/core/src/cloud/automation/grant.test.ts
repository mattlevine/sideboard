import { describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { checkLimits, parseGrant, signGrant, verifyGrant, versionOf } from './grant.js';
import { keyWarningsFor } from './mac-grant.js';
import type { AutomationGrant, AutomationLimits } from './types.js';

/** F17 slice 4: the list a person approves. */
const limits: AutomationLimits = {
  maxRequestsPerRun: 20,
  supabase: { projects: ['example-project'], settingFields: [], maxWindowMinutes: 60 },
};
const grant: AutomationGrant = {
  id: 'auto-1',
  name: 'Example',
  when: { kind: 'every', every: '5m' },
  chatId: 'chat-1',
  command: 'python3 check.py',
  cwd: '/Users/example/scripts',
  home: '/Users/example',
  variables: {},
  keyNames: ['SUPABASE_ACCESS_TOKEN'],
  timeoutMinutes: 10,
  sourceFiles: ['/Users/example/scripts/check.py'],
  stateFiles: ['/Users/example/scripts/seen.json'],
  limits,
  safeToRunTwice: false,
};

describe('automation grant', () => {
  it('takes keys the host has a rule for, each with its limits', () => {
    expect(checkLimits(limits, ['SUPABASE_ACCESS_TOKEN'])).toEqual(limits);
    expect(() => checkLimits(limits, ['SUPABASE_ACCESS_TOKEN', 'OTHER_TOKEN'])).toThrow(/no rule for OTHER_TOKEN/);
    expect(() => checkLimits(limits, [])).toThrow(/Add the key SUPABASE_ACCESS_TOKEN/);
    expect(() => checkLimits({ maxRequestsPerRun: 1 }, ['VERCEL_TOKEN'])).toThrow(/Set the vercel limits/);
    expect(() => checkLimits({ maxRequestsPerRun: 0 }, [])).toThrow(/whole number/);
  });

  it('takes “every Vercel project” from a prompt run’s limits, not from a command grant', () => {
    const all = { maxRequestsPerRun: 20, vercel: { teamId: 'team_example', projects: [], allProjects: true as const, maxWindowMinutes: 60 } };
    expect(checkLimits(all, ['VERCEL_TOKEN'])).toEqual(all);
    expect(parseGrant({ ...grant, keyNames: ['VERCEL_TOKEN'], limits: all })).toBeNull();
    expect(parseGrant({ ...grant, keyNames: ['VERCEL_TOKEN'], limits: { ...all, vercel: { teamId: 'team_example', projects: ['prj_example'], maxWindowMinutes: 60 } } })).not.toBeNull();
  });

  it('parses only a whole, exact grant', () => {
    expect(parseGrant(grant)).toEqual(grant);
    for (const wrong of [
      { ...grant, extra: 1 },
      { ...grant, sourceFiles: ['/etc/hosts'] },
      { ...grant, sourceFiles: ['/Users/example/scripts/*.py'] },
      { ...grant, stateFiles: ['/Users/example/scripts/check.py'] },
      { ...grant, stateFiles: ['/Users/example/scripts/other.sh'] },
      { ...grant, timeoutMinutes: 11 },
      { ...grant, variables: { VERCEL_TOKEN: 'x' } },
    ]) {
      expect(parseGrant(wrong)).toBeNull();
    }
  });

  it('holds for one key, one host and exactly what was signed', () => {
    const device = generateSigningKeyPair();
    const signed = signGrant(device, { grant, host: 'host-a', at: 1 });
    const expected = { signer: device.publicKey, host: 'host-a' };
    expect(verifyGrant(signed, expected)).toEqual(grant);
    expect(verifyGrant(signed, { ...expected, host: 'host-b' })).toBeNull();
    expect(verifyGrant(signed, { ...expected, signer: generateSigningKeyPair().publicKey })).toBeNull();
    expect(verifyGrant({ ...signed, grant: { ...grant, command: 'python3 other.py' } }, expected)).toBeNull();
  });

  it('gives the grant and the file contents one version, in any order', () => {
    const files = [
      { path: '/a', sha256: '1' },
      { path: '/b', sha256: '2' },
    ];
    expect(versionOf(grant, files)).toBe(versionOf(grant, [...files].reverse()));
    expect(versionOf(grant, files)).not.toBe(versionOf(grant, [files[0]!]));
    expect(versionOf(grant, files)).not.toBe(versionOf({ ...grant, command: 'x' }, files));
  });

  it('warns about a key 14 days before it expires', () => {
    const now = Date.parse('2027-01-01T00:00:00');
    const warned = (date: string) => keyWarningsFor('auto-1', 'Example', { VERCEL_TOKEN: date }, now);
    expect(warned('2027-01-16')).toEqual([]);
    expect(warned('2027-01-15')).toMatchObject([{ key: 'VERCEL_TOKEN', days: 14 }]);
    expect(warned('2026-12-31')[0]!.days).toBeLessThanOrEqual(0);
  });
});
