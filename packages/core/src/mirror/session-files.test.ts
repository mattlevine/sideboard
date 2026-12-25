import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertSessionId, claudeProjectDirName, isSessionPath, listSessionFiles, sessionRoot } from './session-files.js';
import { useTmpDirs } from './testing/tmp-dirs.js';

const tmp = useTmpDirs();
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '1a2b3c4d-0000-4000-8000-000000000001';

describe('claudeProjectDirName', () => {
  // Measured against Claude Code 2.1.347 and 2.1.358 (session-resume.e2e.test.ts runs the real CLIs; these are the names they made).
  it('turns every character that is not a letter or digit into a dash', () => {
    expect(claudeProjectDirName('/private/tmp/claude-501/scratch/probe-claude/work')).toBe('-private-tmp-claude-501-scratch-probe-claude-work');
    expect(claudeProjectDirName('/a/dot.name/under_score/sp ace/café/a~b@c+d')).toBe('-a-dot-name-under-score-sp-ace-caf--a-b-c-d');
  });

  it('cuts past 200 characters and adds the base-36 hash of the whole path', () => {
    const path = `/private/tmp/claude-501/scratch/p3/2.1.358/${'y'.repeat(120)}/${'z'.repeat(120)}`;
    const name = claudeProjectDirName(path);
    expect(name).toBe(`${path.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-5d24yj`);
    expect(name).toHaveLength(207);
    expect(claudeProjectDirName(`/private/tmp/claude-501/scratch/p3/2.1.347/${'y'.repeat(120)}/${'z'.repeat(120)}`)).toMatch(/-m0z8mz$/);
  });

  it('keeps a path of exactly 200 characters whole', () => {
    expect(claudeProjectDirName(`/${'a'.repeat(199)}`)).toBe(`-${'a'.repeat(199)}`);
  });
});

describe('session layout', () => {
  it('Claude: under projects/<encoded cwd> of the receiver\'s own checkout; Codex: under sessions', async () => {
    const home = await tmp();
    const cwd = await tmp();
    expect(await sessionRoot('claude', home, cwd)).toBe(join(home, 'projects', claudeProjectDirName(cwd)));
    expect(await sessionRoot('codex', home, cwd)).toBe(join(home, 'sessions'));
  });

  it('Claude: names the folder after the real path of a checkout reached through a link, as the CLI does', async () => {
    const [home, real, holder] = [await tmp(), await tmp(), await tmp()];
    await symlink(real, join(holder, 'link'));
    expect(await sessionRoot('claude', home, join(holder, 'link'))).toBe(join(home, 'projects', claudeProjectDirName(real)));
  });

  it('accepts only session ids', () => {
    expect(() => assertSessionId(ID)).not.toThrow();
    for (const bad of ['', '../x', `${ID}/..`, 'abc', `${ID}*`, ID.toUpperCase()]) expect(() => assertSessionId(bad)).toThrow(/not a session id/);
  });

  it('names the files of a session and nothing else', () => {
    const yes = [`${ID}.jsonl`, `${ID}/subagents/agent-1.jsonl`, `${ID}/tool-results/a/b.txt`];
    const no = [`${OTHER}.jsonl`, `${ID}/settings.local.json`, `${ID}/approvals.json`, `${ID}.json`, `${ID}/`, 'memory/x.md', `x/${ID}.jsonl`, `${ID}/subagents`];
    for (const p of yes) expect(isSessionPath('claude', ID, p), p).toBe(true);
    for (const p of no) expect(isSessionPath('claude', ID, p), p).toBe(false);
    const rollout = `2026/12/24/rollout-2026-12-24T20-57-53-${ID}.jsonl`;
    // Exact names: on the Mac's disk a name that differs by case is the same file, so it is not one we take.
    for (const p of [`${ID}.JSONL`, `${ID.toUpperCase()}.jsonl`, `${ID}/Subagents/a.jsonl`, `${ID}/SUBAGENTS/a.jsonl`, `${ID}/Tool-Results/a.txt`, `${ID}/TOOL-RESULTS/a.txt`]) {
      expect(isSessionPath('claude', ID, p), p).toBe(false);
    }
    for (const p of [rollout.replace('rollout-', 'Rollout-'), rollout.replace('.jsonl', '.JSONL'), rollout.replace(ID, ID.toUpperCase())]) expect(isSessionPath('codex', ID, p), p).toBe(false);
    expect(isSessionPath('codex', ID, rollout)).toBe(true);
    for (const p of [`2026/12/24/rollout-x-${OTHER}.jsonl`, `rollout-x-${ID}.jsonl`, `2026/12/24/rollout-x-${ID}.sqlite`, `2026/12/24/${ID}.jsonl`, `../2026/12/24/rollout-x-${ID}.jsonl`]) {
      expect(isSessionPath('codex', ID, p), p).toBe(false);
    }
  });
});

describe('listSessionFiles', () => {
  it('Claude: the jsonl and the files under subagents and tool-results, with sizes, sorted; not other sessions or other folders', async () => {
    const [home, cwd] = [await tmp(), await tmp()];
    const root = await sessionRoot('claude', home, cwd);
    await mkdir(join(root, ID, 'subagents'), { recursive: true });
    await mkdir(join(root, ID, 'tool-results'), { recursive: true });
    await mkdir(join(root, ID, 'saved'), { recursive: true });
    await writeFile(join(root, `${ID}.jsonl`), 'abc\n');
    await writeFile(join(root, `${OTHER}.jsonl`), 'other\n');
    await writeFile(join(root, ID, 'subagents', 'agent-1.jsonl'), 'sub\n');
    await writeFile(join(root, ID, 'tool-results', 'out.txt'), 'result');
    await writeFile(join(root, ID, 'saved', 'approvals.json'), '{}');
    expect(await listSessionFiles('claude', home, cwd, ID)).toEqual([
      { path: `${ID}.jsonl`, size: 4 },
      { path: `${ID}/subagents/agent-1.jsonl`, size: 4 },
      { path: `${ID}/tool-results/out.txt`, size: 6 },
    ]);
  });

  it('Claude: a session with no folder beside it, and one that is not there', async () => {
    const [home, cwd] = [await tmp(), await tmp()];
    const root = await sessionRoot('claude', home, cwd);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, `${ID}.jsonl`), 'x');
    expect(await listSessionFiles('claude', home, cwd, ID)).toEqual([{ path: `${ID}.jsonl`, size: 1 }]);
    expect(await listSessionFiles('claude', home, cwd, OTHER)).toEqual([]);
  });

  it('Claude: does not list a link, to a file or a folder', async () => {
    const [home, cwd, outside] = [await tmp(), await tmp(), await tmp()];
    const root = await sessionRoot('claude', home, cwd);
    await mkdir(join(root, ID), { recursive: true });
    await writeFile(join(outside, 'secret'), 'secret');
    await symlink(join(outside, 'secret'), join(root, `${ID}.jsonl`));
    await symlink(outside, join(root, ID, 'subagents'));
    expect(await listSessionFiles('claude', home, cwd, ID)).toEqual([]);
  });

  it('Codex: the rollout file of this id under its date folder, not the indexes or other sessions', async () => {
    const [home, cwd] = [await tmp(), await tmp()];
    const day = join(home, 'sessions', '2026', '12', '24');
    await mkdir(day, { recursive: true });
    await writeFile(join(day, `rollout-2026-12-24T20-57-53-${ID}.jsonl`), 'line\n');
    await writeFile(join(day, `rollout-2026-12-24T20-57-54-${OTHER}.jsonl`), 'other\n');
    await writeFile(join(home, 'logs_2.sqlite'), 'db');
    expect(await listSessionFiles('codex', home, cwd, ID)).toEqual([{ path: `2026/12/24/rollout-2026-12-24T20-57-53-${ID}.jsonl`, size: 5 }]);
    expect(await listSessionFiles('codex', await tmp(), cwd, ID)).toEqual([]);
  });

  it('refuses an id that is not one', async () => {
    await expect(listSessionFiles('codex', await tmp(), await tmp(), '../..')).rejects.toThrow(/not a session id/);
  });
});
