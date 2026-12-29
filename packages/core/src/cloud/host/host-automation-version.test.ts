import { describe, expect, it } from 'vitest';
import type { AutomationAttempt, AutomationBundle, AutomationFile, AutomationGrant, AutomationQuery, AutomationRunResult } from '../automation/types.js';
import type { HostAutomationStore } from './host-automation-store.js';
import { REFUSED_BEFORE_FALLBACK, RETRY_FAILED_MS, runTestedVersion, type Attempt } from './host-automation-version.js';

/**
 * Which version of the source files runs in the cloud
 * (docs/system/cloud-automations-run.md), with the runs stood in for.
 */

const approved: AutomationGrant = {
  id: 'a1',
  name: 'Queue length',
  when: { kind: 'every', every: '30m' },
  chatId: 'c1',
  command: 'python3 -u count.py',
  cwd: '/Users/sam/queue',
  home: '/Users/sam',
  variables: {},
  keyNames: ['SUPABASE_ACCESS_TOKEN'],
  timeoutMinutes: 5,
  sourceFiles: ['/Users/sam/queue/count.py'],
  stateFiles: ['/Users/sam/queue/last.json'],
  limits: { maxRequestsPerRun: 10 },
  safeToRunTwice: true,
};

const file = (path: string, role: AutomationFile['role'], text: string): AutomationFile => ({ path, role, mtimeMs: 0, bytes: Buffer.from(text).toString('base64url') });
const text = (files: AutomationFile[], role: AutomationFile['role']) => files.filter((f) => f.role === role).map((f) => Buffer.from(f.bytes, 'base64url').toString());

const bundle = (version: string, state = '1', grant = approved): AutomationBundle => ({
  grant,
  version,
  files: [file(grant.sourceFiles[0]!, 'source', `# ${version}`), file(grant.stateFiles[0]!, 'state', state)],
});

const queries = (of: string) => [{ made: of }] as unknown as AutomationQuery[];

const result = (over: Partial<AutomationRunResult> = {}): AutomationRunResult => ({
  attempts: [{ status: 'exit0', output: 'OK' } as AutomationAttempt],
  notifications: [],
  quiet: true,
  counted: true,
  refused: [],
  state: [file(approved.stateFiles[0]!, 'state', 'from the run')],
  ...over,
});

const FAILED = result({ counted: false, quiet: false, state: null });

function host() {
  const notes = new Map<string, unknown>();
  const held = { grant: approved as AutomationGrant | null, at: 1_000 };
  const store = {
    note: (name: string) => structuredClone(notes.get(name) ?? null),
    setNote: (name: string, value: unknown) => void notes.set(name, structuredClone(value)),
    grant: () => held.grant,
  } as unknown as HostAutomationStore;
  const ran: { test: boolean; source: string; state: string; queries: unknown }[] = [];
  /** How a version's test run and its real runs go. */
  const goes = { test: (_version: string) => result(), real: (_version: string) => result() };
  const fire = (next: AutomationBundle) => {
    const attempt: Attempt = async (run, allowed) => {
      const version = text(run.files, 'source')[0]!.slice(2);
      const test = allowed === 'record';
      ran.push({ test, source: version, state: text(run.files, 'state')[0]!, queries: allowed });
      return { result: test ? goes.test(version) : goes.real(version), queries: test ? queries(version) : [] };
    };
    return runTestedVersion({ store, bundle: next, attempt, now: () => held.at });
  };
  /** What ran since this was last asked, as `test v1` or `run v1`. */
  const since = () => ran.splice(0).map((r) => `${r.test ? 'test' : 'run'} ${r.source}`);
  return { held, ran, goes, fire, since };
}

describe('a version of the source files in the cloud', () => {
  it('is tested before its first run, which starts from the approved state and may send only what the test asked', async () => {
    const h = host();
    await h.fire(bundle('v1'));
    expect(h.ran).toEqual([
      { test: true, source: 'v1', state: '1', queries: 'record' },
      // The test run's state is thrown away.
      { test: false, source: 'v1', state: '1', queries: queries('v1') },
    ]);
    h.ran.length = 0;
    await h.fire(bundle('v1', '2'));
    expect(h.ran).toEqual([{ test: false, source: 'v1', state: '2', queries: queries('v1') }]);
  });

  it('keeps the last good one, with the latest state, while a new one fails its test, and tries again an hour later', async () => {
    const h = host();
    await h.fire(bundle('v1'));
    h.since();
    h.goes.test = () => FAILED;
    await h.fire(bundle('v2', '2'));
    expect(h.ran.at(-1)).toEqual({ test: false, source: 'v1', state: '2', queries: queries('v1') });
    expect(h.since()).toEqual(['test v2', 'run v1']);

    h.held.at += RETRY_FAILED_MS - 1;
    await h.fire(bundle('v2', '3'));
    expect(h.since()).toEqual(['run v1']);

    h.held.at += 1;
    h.goes.test = () => result();
    await h.fire(bundle('v2', '4'));
    expect(h.since()).toEqual(['test v2', 'run v2']);
  });

  it('does not count, and says why, when the first one fails its test', async () => {
    const h = host();
    h.goes.test = () => FAILED;
    const out = await h.fire(bundle('v1'));
    expect(out).toMatchObject({ counted: false, quiet: false, state: null });
    expect(out.attempts.at(-1)!.output).toContain('did not pass its test run');
    expect(h.since()).toEqual(['test v1']);
    // With nothing else to run it is tested at the next firing, without waiting.
    await h.fire(bundle('v1'));
    expect(h.since()).toEqual(['test v1']);
  });

  it('does not take a test that was refused a request', async () => {
    const h = host();
    h.goes.test = () => result({ refused: ['not allowed'] });
    expect((await h.fire(bundle('v1'))).counted).toBe(false);
    expect(h.since()).toEqual(['test v1']);
  });

  it('gives way to the one before after enough refused runs in a row', async () => {
    const h = host();
    await h.fire(bundle('v1'));
    await h.fire(bundle('v2'));
    h.since();
    const refused = () => result({ counted: false, refused: ['not allowed'] });
    h.goes.real = refused;
    for (let n = 1; n < REFUSED_BEFORE_FALLBACK; n++) await h.fire(bundle('v2'));
    // A counted run starts the count again.
    h.goes.real = () => result();
    await h.fire(bundle('v2'));
    h.goes.real = refused;
    for (let n = 0; n < REFUSED_BEFORE_FALLBACK; n++) await h.fire(bundle('v2'));
    expect(new Set(h.since())).toEqual(new Set(['run v2']));
    h.goes.real = () => result();
    await h.fire(bundle('v2'));
    expect(h.since()).toEqual(['run v1']);
  });

  it('is tested again after a change to the approval, and keeps nothing for one replaced during the run', async () => {
    const h = host();
    await h.fire(bundle('v1'));
    h.since();
    const changed = { ...approved, limits: { maxRequestsPerRun: 20 } };
    // Replaced while the test goes: what it found is not kept.
    h.held.grant = approved;
    await h.fire(bundle('v1', '1', changed));
    expect(h.since()).toEqual(['test v1', 'run v1']);
    h.held.grant = changed;
    await h.fire(bundle('v1', '1', changed));
    expect(h.since()).toEqual(['test v1', 'run v1']);
    await h.fire(bundle('v1', '1', changed));
    expect(h.since()).toEqual(['run v1']);
  });
});
