/** Parts of a prompt automation's run that need no cloud (docs/system/cloud-automations-prompts.md). */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { releasableItems } from '../host/launch-release.js';
import type { VaultItem } from '../host/host-store.js';
import type { WorkspaceRow } from '../host/machine-registry.js';
import { attachmentBlock } from '../../composer/attachment-block.js';
import { DirectSpawner } from './agent-spawner.js';
import { linkMacPath, macPathScript, macPathSegments } from './mac-path.js';
import { parsePromptRun, PromptRunTurns, resetsCheckout } from './prompt-run.js';
import { promptRunEndOf, runError, RUN_ERROR_MAX_CHARS } from './prompt-run-wire.js';
import { resetCheckout, resetNote } from './reset-checkout.js';
import { WORKSPACE_SPEAKS } from './wire.js';
import type { WorkspaceStore } from './workspace-store.js';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-prompt-run-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the image', () => {
  it('says it runs the automation kind', () => {
    expect(WORKSPACE_SPEAKS.features).toContain('automation');
  });
});

describe('the Mac path of an automation’s checkout', () => {
  const sh = (script: string) => execFileSync('sh', ['-c', script], { stdio: 'pipe' });
  const make = (root: string, path: string) => sh(macPathScript(path, '/work/checkout', root)!);

  it('is linked once, spaces and quotes and all, and again at the next boot', () => {
    const root = temp();
    const path = "/Users/alex/My Code/wid'gets $(touch x)";
    make(root, path);
    make(root, path);
    expect(readlinkSync(join(root, path))).toBe('/work/checkout');
  });

  it('never goes through a link on the way, so nothing is made inside the checkout or elsewhere', () => {
    const root = temp();
    const elsewhere = temp();
    mkdirSync(join(root, 'Users', 'alex'), { recursive: true });
    symlinkSync(elsewhere, join(root, 'Users', 'alex', 'code'));
    expect(() => make(root, '/Users/alex/code/widgets')).toThrow();
    expect(existsSync(join(elsewhere, 'widgets'))).toBe(false);
  });

  it('replaces nothing that is there', () => {
    const root = temp();
    mkdirSync(join(root, 'Users', 'alex', 'widgets'), { recursive: true });
    expect(() => make(root, '/Users/alex/widgets')).toThrow();
    expect(lstatSync(join(root, 'Users', 'alex', 'widgets')).isDirectory()).toBe(true);
    symlinkSync('/somewhere', join(root, 'Users', 'alex', 'other'));
    expect(() => make(root, '/Users/alex/other')).toThrow();
    expect(readlinkSync(join(root, 'Users', 'alex', 'other'))).toBe('/somewhere');
  });

  it.each(['/etc/passwd', '/work/checkout', '/Users/alex', '/Users/alex/../../etc', '/Users//x/y', 'Users/alex/x', '/Users/alex/a\nb'])('is refused for %j', (path) => {
    expect(macPathSegments(path)).toBeNull();
  });

  it('is said when it cannot be made, and the boot goes on', () => {
    const said: string[] = [];
    linkMacPath('/etc/x', () => expect.fail('ran'), (line) => said.push(line));
    linkMacPath('/Users/alex/widgets', () => { throw new Error('read-only'); }, (line) => said.push(line));
    linkMacPath(null, () => expect.fail('ran'), (line) => said.push(line));
    expect(said).toEqual([expect.stringContaining('not a folder'), expect.stringContaining('read-only')]);
  });
});

describe('the reset before a run', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (cwd: string, text: string) => {
    writeFileSync(join(cwd, 'readme.txt'), `${text}\n`);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-qm', text);
  };
  function repo(branch = 'trunk') {
    const dir = temp();
    const origin = join(dir, 'origin.git');
    const checkout = join(dir, 'checkout');
    git(dir, 'init', '-q', '--bare', '-b', branch, origin);
    git(dir, 'clone', '-q', origin, checkout);
    git(checkout, 'checkout', '-q', '-b', branch);
    writeFileSync(join(checkout, '.gitignore'), 'deps/\n');
    commit(checkout, 'one');
    git(checkout, 'push', '-q', 'origin', branch);
    git(checkout, 'remote', 'set-head', 'origin', branch);
    const reset = () => resetCheckout({ spawner: new DirectSpawner(), checkoutDir: checkout, env: { PATH: process.env.PATH ?? '', HOME: dir }, now: Date.UTC(2027, 0, 4, 9) });
    return { dir, origin, checkout, reset };
  }

  it('gets what GitHub has now, on the default branch whatever its name, and leaves ignored files', async () => {
    const { dir, origin, checkout, reset } = repo();
    const other = join(dir, 'other');
    git(dir, 'clone', '-q', origin, other);
    commit(other, 'two');
    git(other, 'push', '-q');
    mkdirSync(join(checkout, 'deps'));
    writeFileSync(join(checkout, 'deps', 'built'), 'x');
    const answer = await reset();
    expect(answer).toEqual({ ok: true, branch: 'trunk', stashed: false, kept: [] });
    expect(readFileSync(join(checkout, 'readme.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(join(checkout, 'deps', 'built'))).toBe(true);
    expect(resetNote(answer as never)).toBeNull();
  });

  it('keeps an unfinished merge, a detached commit and a stale lock from stopping it', async () => {
    const { checkout, reset } = repo();
    git(checkout, 'checkout', '-q', '-b', 'side');
    commit(checkout, 'side');
    git(checkout, 'checkout', '-q', 'trunk');
    commit(checkout, 'mine');
    expect(() => git(checkout, 'merge', 'side')).toThrow();
    const lock = join(checkout, '.git', 'index.lock');
    writeFileSync(lock, '');
    utimesSync(lock, new Date(0), new Date(0));
    const first = await reset();
    const mine = expect.stringMatching(/^sideboard\/kept-20270104090000-[0-9a-f]{10}$/);
    expect(first).toMatchObject({ ok: true, stashed: true, kept: [mine] });
    expect(git(checkout, 'log', '-1', '--format=%s', (first as { kept: string[] }).kept[0]!)).toBe('mine');
    expect(git(checkout, 'status', '--porcelain')).toBe('');
    expect(resetNote(first as never)).toContain('stash');

    git(checkout, 'checkout', '-q', '--detach');
    commit(checkout, 'loose');
    const second = await reset();
    expect(second).toMatchObject({ ok: true, kept: [expect.stringContaining('sideboard/kept-')] });
    expect(git(checkout, 'branch', '--list', 'sideboard/kept-*', '--format=%(subject)')).toContain('loose');

    // And with files to stash at the same time: the stash is no place to keep a commit.
    git(checkout, 'checkout', '-q', '--detach');
    commit(checkout, 'adrift');
    writeFileSync(join(checkout, 'scratch.txt'), 'untracked\n');
    const third = await reset();
    expect(third).toMatchObject({ ok: true, stashed: true, kept: [expect.stringContaining('sideboard/kept-')] });
    expect(git(checkout, 'log', '-1', '--format=%s', (third as { kept: string[] }).kept[0]!)).toBe('adrift');
  });

  it('says why it could not', async () => {
    const { origin, reset } = repo();
    rmSync(origin, { recursive: true, force: true });
    expect(await reset()).toEqual({ ok: false, error: expect.stringContaining('the repository could not be fetched') });
  });
});

describe('who a reset and keys are for', () => {
  it('resets only an automation’s own checkout', () => {
    const automation = { id: 'p1', macPath: null, sealed: false };
    const repo = 'example/widgets';
    expect(resetsCheckout({ kind: 'automation', promptAutomation: automation, repo }, true)).toBe(true);
    expect(resetsCheckout({ kind: 'automation', promptAutomation: automation, repo }, false)).toBe(false);
    expect(resetsCheckout({ kind: 'orchestration', promptAutomation: automation, repo: '' }, true)).toBe(false);
    expect(resetsCheckout({ repo }, true)).toBe(false);
    expect(resetsCheckout({ kind: 'automation', promptAutomation: automation, repo: '' }, true)).toBe(false);
  });

  it('takes the host’s follow-up as the run’s only when the last message there was the run', () => {
    const run = { id: 'r1' };
    const of = (...turns: { sendOpId?: string; run?: typeof run; state?: string }[]) =>
      new PromptRunTurns({ chat: () => ({ turns: turns.map((t, i) => ({ state: i === turns.length - 1 ? 'running' : 'done', ...t })) }) } as unknown as WorkspaceStore).runOf('c1');
    expect(of({ sendOpId: 'a', run })).toEqual(run);
    expect(of({ sendOpId: 'a', run }, {})).toEqual(run);
    expect(of({ sendOpId: 'a', run }, {}, {})).toEqual(run);
    // The person wrote after it: their turn, and what follows it, are theirs.
    expect(of({ sendOpId: 'a', run }, { sendOpId: 'b' })).toBeUndefined();
    expect(of({ sendOpId: 'a', run }, { sendOpId: 'b' }, {})).toBeUndefined();
  });

  it('keeps the Vercel and Supabase tokens from an automation’s workspace, and only from there', () => {
    const key = (name: string) => ({ id: name, version: 1, project: 'proj_1', kind: 'cli', name, value: 'made-up', cloudOnly: true, cloudOnlyConfirmed: true }) as unknown as VaultItem;
    const items = [key('VERCEL_TOKEN'), key('SUPABASE_ACCESS_TOKEN'), key('WIDGET_TOKEN')];
    // The approval names every one of them, so what is kept back is kept back for another reason.
    const named = items.map((i) => i.name);
    const names = (over: Partial<WorkspaceRow>) => Object.keys(releasableItems(items, { project: 'proj_1', ...over } as WorkspaceRow, null, new Set(), false, undefined, undefined, named).env).sort();
    expect(names({ kind: 'automation', promptAutomation: { id: 'p1', macPath: null, sealed: false } })).toEqual(['WIDGET_TOKEN']);
    expect(names({})).toEqual(['SUPABASE_ACCESS_TOKEN', 'VERCEL_TOKEN', 'WIDGET_TOKEN']);
  });

  it('gives a run only keys confirmed for the cloud, of its project or shared, even on a host outside preview', () => {
    const key = (name: string, project: string, confirmed: boolean) => ({ id: name, version: 1, project, kind: 'env', name, value: 'made-up', cloudOnly: confirmed, cloudOnlyConfirmed: confirmed }) as unknown as VaultItem;
    const items = [key('MINE', 'proj_1', true), key('SHARED', '', true), key('UNCONFIRMED', 'proj_1', false), key('THEIRS', 'proj_2', true)];
    const row = (over: Partial<WorkspaceRow>) => ({ project: 'proj_1', repo: 'example/widgets', ...over }) as WorkspaceRow;
    // Named by the approval, or a run gets none of them.
    const named = items.map((i) => i.name);
    const names = (over: Partial<WorkspaceRow>) => Object.keys(releasableItems(items, row(over), null, new Set(), false, undefined, undefined, named).env).sort();
    const promptAutomation = { id: 'p1', macPath: null, sealed: false };
    expect(names({ kind: 'automation', promptAutomation })).toEqual(['MINE', 'SHARED']);
    expect(names({ kind: 'orchestration', promptAutomation })).toEqual([]);
    expect(names({})).toEqual(['MINE', 'SHARED', 'UNCONFIRMED']);
  });
});

describe('a run as it arrives', () => {
  const run = { run: 'r1', chatId: 'c1', title: 't', text: 'go', reset: true };
  it('is read with what is missing left unset, and refused when it is not one', () => {
    expect(parsePromptRun(run)).toMatchObject({ attachments: [], model: null, effort: null, fast: null, planMode: null, reset: true });
    expect(parsePromptRun({ ...run, text: '' })).toBeNull();
    expect(parsePromptRun({ ...run, run: undefined })).toBeNull();
    expect(parsePromptRun({ ...run, attachments: [{ id: 'a' }] })).toBeNull();
    const notes = { id: 'a1', name: 'notes.md', kind: 'file', content: 'made up notes' };
    expect(parsePromptRun({ ...run, attachments: [notes] })?.attachments).toEqual([notes]);
  });

  it('puts its attachments in the prompt by content, naming where each was on the Mac', () => {
    expect(attachmentBlock([])).toBe('');
    expect(attachmentBlock([{ name: 'notes.md', kind: 'file', content: 'made up', path: '.context/notes.md' }])).toContain('On the person’s Mac: `.context/notes.md`\n\nmade up');
  });
});

describe('what ended a run’s turn', () => {
  // Made up, and put together so that no scanner takes one for a key.
  const model = ['sk', 'ant', 'made-up-0123456789'].join('-');
  const jwt = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJub2JvZHkifQ', 'bm90LXJlYWw'].join('.');

  it('is kept with the launch’s secrets and anything shaped like a key masked, on one line, and bounded', () => {
    const held = 'connected-token-with-no-shape';
    const said = runError(`API Error: 401\nfor ${held} and ${model}, \u0007Bearer abc.def-ghij and ${jwt}`, [held]);
    expect(said).toBe('API Error: 401 for *** and ***, Bearer *** and ***');
    // A secret that holds another goes whole.
    expect(runError('abcdefgh-and-more', ['abcdefgh', 'abcdefgh-and-more'])).toBe('***');
    // Masked before it is cut, so no half of a key is left at the end.
    const long = runError(`${'x'.repeat(RUN_ERROR_MAX_CHARS - 5)} ${model} and more`);
    expect(long).toHaveLength(RUN_ERROR_MAX_CHARS);
    expect(long).not.toContain('sk-');
  });

  it('is said after how it ended, masked again by whoever reads it, and only for a turn that failed', () => {
    const end = (state: string, extra: Record<string, unknown>) => promptRunEndOf({ state, promptRun: { run: 'r1', ...extra } })!.reason;
    expect(end('failed', { error: `it broke on ${model}` })).toBe('the turn ended failed: it broke on ***');
    expect(end('failed', {})).toBe('the turn ended failed');
    expect(end('failed', { error: 'x', cannot: 'a script is missing' })).toBe('a script is missing');
    expect(end('cancelled', { error: 'x' })).toBe('the turn ended cancelled');
    expect(end('done', { error: 'x' })).toBeNull();
  });
});
