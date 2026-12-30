/** F17: what a cloud run uses, and the files that go with it (docs/system/cloud-automations-prompts.md). All data is made up. */
import { describe, expect, it } from 'vitest';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { parseRecordReturn, parseRunBundle, parseRunRecordAnswer, parseRunReturn, RUN_PART_CHARS, RUN_PARTS_MAX, runDigest, runParts, type RunBundle, type RunReturn } from '../workspace/run-folder-wire.js';
import { parseRunUses, runFilesProblem, runHostProblem } from './run-uses-spec.js';
import { approvedQueries, connectionsOf, needsRecordRun, queryAllowed, recordRunAsk, RUN_FILES_MAX, RUN_HOSTS_MAX, type RunApproved, type RunUses } from './run-uses.js';
import type { AutomationFile, AutomationQuery } from './types.js';

const HOME = '/Users/alex';
const AT = `${HOME}/jobs/stock`;

const uses: RunUses = {
  folder: AT,
  source: [`${AT}/count.py`],
  instructions: [`${HOME}/.claude/CLAUDE.md`],
  state: [`${AT}/last.json`],
  limits: { supabase: { projects: ['widgets'], settingFields: [], maxWindowMinutes: 60 }, maxRequestsPerRun: 20 },
  projectKeys: [],
  mcp: ['catalogue'],
  tools: ['python3'],
  network: { mode: 'sealed', hosts: ['status.example.com'] },
  command: { command: 'python3 count.py', cwd: AT, timeoutMinutes: 5 },
  postsTo: { chatId: 'chat-1', title: 'Stock room', agent: 'claude', model: null },
};

const file = (path: string, role: AutomationFile['role'], text = 'made up'): AutomationFile => ({
  path,
  role,
  mtimeMs: 1,
  bytes: Buffer.from(text).toString('base64url'),
});

const files = [file(`${AT}/count.py`, 'source'), file(`${HOME}/.claude/CLAUDE.md`, 'source'), file(`${AT}/last.json`, 'state', '{}')];

describe('what a run uses', () => {
  it('is taken whole, and a run that uses nothing too', () => {
    expect(parseRunUses(uses, HOME)).toEqual(uses);
    expect(parseRunUses(USES_NOTHING, HOME)).toEqual(USES_NOTHING);
    expect(connectionsOf(uses)).toEqual(['supabase']);
  });

  const open = { mode: 'open' } as const;
  it.each<[string, Partial<Record<keyof RunUses | 'extra', unknown>>]>([
    ['an extra field', { extra: true }],
    ['a path spelled as a folder', { source: [`${AT}/`] }],
    ['a pattern', { source: [`${AT}/*.py`] }],
    ['a refused folder', { source: [`${HOME}/.ssh/config`] }],
    ['a file outside the home folder', { source: ['/etc/hosts'] }],
    ['a path that climbs', { source: [`${AT}/../count.py`] }],
    ['a state file that could be code', { state: [`${AT}/last.py`] }],
    ['the same file twice', { state: [`${AT}/count.py`] }],
    ['a file that is also a folder', { source: [`${AT}/data`, `${AT}/data/count.py`] }],
    ['a file that is where it starts', { source: [AT] }],
    ['more files than the cap', { source: Array.from({ length: RUN_FILES_MAX }, (_, i) => `${AT}/f${i}.py`) }],
    ['more sites than the cap', { network: { mode: 'sealed', hosts: Array.from({ length: RUN_HOSTS_MAX + 1 }, (_, i) => `s${i}.example.com`) } }],
    ['a connection on an open network', { network: open, mcp: [] }],
    ['a project key on an open network', { network: open, limits: null, mcp: [], projectKeys: ['WIDGET_TOKEN'] }],
    ['an MCP server on an open network', { network: open, limits: null }],
    ['a connection’s token as a project key', { projectKeys: ['SUPABASE_ACCESS_TOKEN'] }],
    ['an agent’s own key', { projectKeys: ['CLAUDE_CODE_OAUTH_TOKEN'] }],
    ['limits that name no vendor', { limits: { maxRequestsPerRun: 1 } }],
    ['limits with no project', { limits: { supabase: { projects: [], settingFields: [], maxWindowMinutes: 60 }, maxRequestsPerRun: 1 } }],
    ['a command that runs too long', { command: { command: 'python3 count.py', cwd: AT, timeoutMinutes: 11 } }],
    ['a command outside the home folder', { command: { command: 'python3 count.py', cwd: '/tmp', timeoutMinutes: 1 } }],
    ['a chat to post to with no agent', { postsTo: { chatId: 'chat-1', title: 'Stock room', agent: 'nobody', model: null } }],
    ['a field left out', { tools: undefined }],
  ])('is refused with %s', (_what, change) => {
    expect(parseRunUses({ ...uses, ...change }, HOME)).toBeNull();
  });

  it.each([
    'localhost',
    'printer.local',
    'sprite.internal',
    '10.0.0.1',
    '*.example.com',
    'Status.example.com',
    'https://status.example.com',
    'status.example.com.',
    'github.com',
    'raw.githubusercontent.com',
    'api.supabase.com',
    'api.vercel.com',
    'api.anthropic.com',
  ])('lists no site called %s', (name) => {
    expect(runHostProblem(name)).not.toBeNull();
    expect(parseRunUses({ ...uses, network: { mode: 'sealed', hosts: [name] } }, HOME)).toBeNull();
  });

  const APP = `${HOME}/Library/Application Support/sideboard`;
  it.each([
    `${AT}/.env`,
    `${AT}/.env.local`,
    `${AT}/.Env.production`,
    `${AT}/.envrc`,
    `${HOME}/.claude/.credentials.json`,
    `${HOME}/.claude.json`,
    `${HOME}/.claude/settings.json`,
    `${HOME}/.claude/history.jsonl`,
    `${HOME}/.claude/projects/-Users-alex-jobs/5f0c.jsonl`,
    `${HOME}/.codex/auth.json`,
    `${HOME}/.codex/config.toml`,
    `${HOME}/.config/gh/hosts.yml`,
    `${HOME}/.netrc`,
    `${HOME}/.npmrc`,
    `${HOME}/.git-credentials`,
    `${AT}/id_ed25519`,
    `${AT}/id_rsa_stock`,
    `${AT}/server.pem`,
    `${AT}/signing.p12`,
    `${AT}/credentials.json`,
    `${HOME}/.docker/config.json`,
    `${HOME}/.kube/config`,
    `${APP}/settings.json`,
    `${APP}/global/notes.json`,
    `${HOME}/library/application support/com.vercel.cli/auth.json`,
    `${HOME}/.claude/file-history/5f0c/1`,
  ])('never takes %s, to read or to write', (path) => {
    const open: RunUses = { ...USES_NOTHING };
    expect(parseRunUses({ ...open, source: [path] }, HOME)).toBeNull();
    expect(parseRunUses({ ...open, instructions: [path] }, HOME)).toBeNull();
    if (path.endsWith('.json') || path.endsWith('.yml')) expect(parseRunUses({ ...open, state: [path] }, HOME)).toBeNull();
  });

  it.each([
    `${HOME}/.claude/CLAUDE.md`,
    `${HOME}/.claude/projects/-Users-alex-jobs/memory/MEMORY.md`,
    `${HOME}/.claude/skills/count/SKILL.md`,
    `${HOME}/.codex/AGENTS.md`,
    `${AT}/env.example`,
    `${AT}/keys.py`,
    `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/stock/parts.csv`,
  ])('still takes %s', (path) => {
    expect(parseRunUses({ ...USES_NOTHING, source: [path] }, HOME)).not.toBeNull();
  });

  it('sends a database query only as approved, and other reads within their limits', () => {
    const approved: AutomationQuery[] = [{ kind: 'sql', project: 'widgets', text: 'select count(*) from parts' }];
    expect(queryAllowed(approved[0]!, approved)).toBe(true);
    expect(queryAllowed({ ...approved[0]!, text: 'select * from parts' }, approved)).toBe(false);
    expect(queryAllowed({ ...approved[0]!, project: 'gadgets' }, approved)).toBe(false);
    expect(queryAllowed(approved[0]!, [])).toBe(false);
    expect(queryAllowed({ kind: 'log', project: 'widgets', text: 'select 1' }, [])).toBe(true);
    expect(queryAllowed({ kind: 'metrics', project: 'widgets', text: '{}' }, [])).toBe(true);
  });
});

describe('a command job’s queries', () => {
  const held: RunApproved = { v: 2, version: 'v1', commit: 'a'.repeat(40), queries: [{ kind: 'sql', project: 'widgets', text: 'select count(*) from parts' }] };
  const run = { uses, project: true, version: 'v1' };

  it('are recorded by a run of the command, asked for when there may be something new', () => {
    expect(needsRecordRun(uses)).toBe(true);
    expect(recordRunAsk(run, null)).toEqual({ recorded: null });
    expect(recordRunAsk(run, held)).toEqual({ recorded: held.commit });
    expect(recordRunAsk({ ...run, version: 'v2' }, held)).toEqual({ recorded: null });
    // With no checkout nothing moves under a version.
    expect(recordRunAsk({ ...run, project: false }, { ...held, commit: null })).toBeNull();
    expect(recordRunAsk({ ...run, uses: { ...uses, command: null } }, null)).toBeNull();
    expect(recordRunAsk({ ...run, uses: { ...uses, limits: null } }, null)).toBeNull();
  });

  it('are what that version may send, and nothing for another', () => {
    expect(queryAllowed(held.queries[0]!, approvedQueries('v1', held))).toBe(true);
    expect(queryAllowed(held.queries[0]!, approvedQueries('v2', held))).toBe(false);
    expect(approvedQueries('v1', null)).toEqual([]);
  });

  it('come from a machine that says it ran the command and kept no state', () => {
    expect(parseRunRecordAnswer({ ok: true, commit: null, ran: true })).not.toBeNull();
    expect(parseRunRecordAnswer({ ok: true, commit: held.commit, ran: false })).toEqual({ ok: true, commit: held.commit, ran: false });
    expect(parseRunRecordAnswer({ ok: false, error: 'no checkout' })).not.toBeNull();
    expect(parseRunRecordAnswer({ ok: true, commit: 'main', ran: true })).toBeNull();
    expect(parseRunRecordAnswer({ ok: true, commit: null })).toBeNull();

    const command = { attempts: [{ status: 'exit 0', output: '' }], quiet: true, counted: true };
    const back = { v: 2, run: 'cloud-1', state: null, command, missing: [] };
    const sent = { run: 'cloud-1', uses };
    expect(parseRecordReturn(JSON.stringify(back), sent)).toEqual(back);
    expect(parseRecordReturn(JSON.stringify({ ...back, state: [file(`${AT}/last.json`, 'state', '{}')] }), sent)).toBeNull();
    expect(parseRecordReturn(JSON.stringify({ ...back, command: null }), sent)).toBeNull();
  });
});

describe('a run’s files', () => {
  it('are every file it reads and the state there is, and nothing else', () => {
    expect(runFilesProblem(uses, files)).toBeNull();
    // Not written yet.
    expect(runFilesProblem(uses, files.slice(0, 2))).toBeNull();
    expect(runFilesProblem(uses, files.slice(1))).toBe('a file the run reads is not there');
    expect(runFilesProblem(uses, [...files, file(`${AT}/other.txt`, 'source')])).toBe('the files are not the approved ones');
    expect(runFilesProblem(uses, [...files, files[0]!])).toBe('the files are not the approved ones');
    expect(runFilesProblem(uses, [...files.slice(0, 2), file(`${AT}/last.json`, 'source')])).toBe('the files are not the approved ones');
    expect(runFilesProblem(uses, [...files.slice(0, 2), file(`${AT}/last.json`, 'state', '#!/bin/sh')])).toBe('a state file holds data only');
    const big = file(`${AT}/count.py`, 'source', 'x'.repeat(5 * 1024 * 1024 + 1));
    expect(runFilesProblem(uses, [big, ...files.slice(1)])).toBe('the source files are too large');
  });

  const bundle: RunBundle = { v: 2, run: 'cloud-1', home: HOME, uses, files };

  it('cross to the workspace in parts and are checked there', () => {
    const big: RunBundle = { ...bundle, files: [file(`${AT}/count.py`, 'source', '\\'.repeat(2 * 1024 * 1024)), ...files.slice(1)] };
    const parts = runParts(big);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.length).toBeLessThanOrEqual(RUN_PARTS_MAX);
    for (const data of parts) {
      const frame = JSON.stringify({ type: 'run-files', id: 'i'.repeat(64), run: big.run, part: 0, parts: parts.length, data });
      expect(data.length).toBeLessThanOrEqual(RUN_PART_CHARS);
      expect(Buffer.byteLength(frame)).toBeLessThan(1024 * 1024);
    }
    expect(parseRunBundle(parts.join(''))).toEqual(big);
    expect(runDigest(parts.join(''))).toBe(runDigest(JSON.stringify(big)));
  });

  it('cross in frames that are under the channel’s size in bytes, whatever the characters', () => {
    // Three bytes each, so a full part of them is the largest frame there is.
    const [data] = runParts({ ...bundle, run: '€'.repeat(RUN_PART_CHARS * 2) }).slice(1);
    expect(data).toHaveLength(RUN_PART_CHARS);
    const frame = JSON.stringify({ type: 'run-files', id: 'i'.repeat(64), run: 'r'.repeat(64), part: 63, parts: 64, data });
    expect(Buffer.byteLength(frame)).toBeLessThan(1024 * 1024);
  });

  it('are refused there when they are not what the bundle says it uses', () => {
    expect(parseRunBundle(JSON.stringify(bundle))).toEqual(bundle);
    expect(parseRunBundle(JSON.stringify({ ...bundle, v: 1 }))).toBeNull();
    expect(parseRunBundle(JSON.stringify({ ...bundle, files: [...files, file(`${AT}/x.sh`, 'source')] }))).toBeNull();
    expect(parseRunBundle(JSON.stringify({ ...bundle, uses: { ...uses, state: [`${AT}/last.sh`] } }))).toBeNull();
    expect(parseRunBundle('not json')).toBeNull();
  });

  it('come back as the listed state only, checked as the machine’s own word', () => {
    const back: RunReturn = { v: 2, run: 'cloud-1', state: [file(`${AT}/last.json`, 'state', '{"n":2}')], command: { attempts: [{ status: 'exit 0', output: 'OK\n' }], quiet: true, counted: true }, missing: [`${AT}/prices.csv`] };
    const read = (over: object) => parseRunReturn(JSON.stringify({ ...back, ...over }), bundle);
    expect(read({})).toEqual(back);
    expect(read({ state: null, command: null, missing: [] })).not.toBeNull();
    expect(read({ run: 'cloud-2' })).toBeNull();
    expect(read({ state: [file(`${AT}/count.py`, 'state')] })).toBeNull();
    expect(read({ state: [file(`${AT}/count.py`, 'source')] })).toBeNull();
    expect(read({ state: [file(`${AT}/last.json`, 'state', '#!/bin/sh')] })).toBeNull();
    expect(read({ command: { attempts: 'none' } })).toBeNull();
    expect(read({ missing: [1] })).toBeNull();
  });
});
