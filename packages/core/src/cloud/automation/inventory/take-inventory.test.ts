import { writeFileSync, symlinkSync, linkSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSchedule, getSchedule, recordScheduleRun } from '../../../store/schedules.js';
import type { MessagePart } from '../../../types/thread.js';
import { macHome } from '../mac-grant.js';
import { parseRunUses } from '../run-uses-spec.js';
import { DRY_BEDS, FAKE_KEY, GROWERS, PROJECT_REF, chat, greenhouse, said, tool, write } from './inventory-fixtures.js';
import { inventoryChanges, inventoryStale, takeInventoryWith } from './take-inventory.js';

describe('the inventory of a prompt automation', () => {
  it('lists the files the job uses and nothing else from the folders beside it', async () => {
    const f = greenhouse();
    const inventory = await takeInventoryWith(f.scheduleId, f.deps());
    const { uses } = inventory;
    const all = [...uses.source, ...uses.instructions, ...uses.state];

    expect(uses.folder).toBe(f.job);
    expect(uses.source.sort()).toEqual(
      [join(f.job, 'check.py'), join(f.job, 'helpers.py'), join(f.job, 'limits.csv'), join(f.shared, 'db.py'), join(f.shared, 'watering.md')].sort(),
    );
    expect(uses.state.sort()).toEqual([join(f.job, 'findings.log'), join(f.job, 'last_run'), join(f.job, 'seen.json')].sort());
    expect(uses.instructions).toEqual([join(f.home, '.claude', 'CLAUDE.md')]);
    expect(all.filter((p) => p.startsWith(f.secrets))).toEqual([]);
    expect(all).not.toContain(join(f.shared, 'old-export.csv'));
    expect(all).not.toContain(join(f.job, 'local-settings.txt'));
    expect(parseRunUses(uses, f.home)).toEqual(uses);
    expect(inventory.blockers).toEqual([]);
  });

  it('says what it left out, and why', async () => {
    const f = greenhouse();
    const { cannotFollow } = await takeInventoryWith(f.scheduleId, f.deps());
    const said = cannotFollow.join('\n');
    expect(said).toContain(`${join(f.shared, 'old-export.csv')} is named by db.py, which is outside the job folder`);
    expect(said).toContain(`Keys and sign-ins are not sent: ${join(f.secrets, 'prod.env')}`);
    expect(said).toContain(`${join(f.job, 'local-settings.txt')} holds what looks like a Supabase key`);
    expect(said).toContain(`Left out: ${join(f.job, 'notes.md')} (Only looked at once)`);
    // Named only in a comment, or read in an unrelated turn of the chat it posts to.
    expect(said).not.toContain('diary.md');
  });

  it('lists the queries as the text the code sends, the one only sent on a finding too', async () => {
    const f = greenhouse();
    const { uses, notCovered } = await takeInventoryWith(f.scheduleId, f.deps());
    expect(uses.queries).toEqual([
      { project: PROJECT_REF, text: DRY_BEDS },
      { project: PROJECT_REF, text: GROWERS },
    ]);
    expect(notCovered).toEqual(['check.py line 32 sends a query that is built while it runs']);
  });

  it('works out the connections, sites, programs and the chat it posts to, each with a reason', async () => {
    const f = greenhouse();
    const { uses, reasons } = await takeInventoryWith(f.scheduleId, f.deps());
    expect(uses.limits).toEqual({ maxRequestsPerRun: 200, supabase: { projects: [PROJECT_REF], settingFields: [], maxWindowMinutes: 1440 } });
    expect(uses.network).toEqual({ mode: 'sealed', hosts: ['status.greenhouse-sensors.com'] });
    expect(uses.tools).toEqual(['curl', 'python3']);
    expect(uses.postsTo).toEqual({ chatId: f.replyChatId, title: 'Growers', agent: 'claude', model: null });
    expect(uses.command).toEqual({ command: 'python3 check.py', cwd: f.job, timeoutMinutes: 10 });
    expect(uses.projectKeys).toEqual([]);
    const items = new Set(reasons.map((r) => r.item));
    for (const item of [...uses.source, ...uses.instructions, ...uses.state, ...uses.tools, 'supabase', f.replyChatId]) expect(items).toContain(item);
    expect(reasons.find((r) => r.item === join(f.shared, 'db.py'))?.why).toBe('Loaded by check.py; The job uses it');
  });

  it('holds a proposal to what was collected', async () => {
    const f = greenhouse();
    const wanted = [join(f.secrets, 'diary.md'), join(f.secrets, 'service-account.json'), join(f.shared, 'old-export.csv'), join(f.job, '..', 'private', 'diary.md')];
    const { uses } = await takeInventoryWith(
      f.scheduleId,
      f.deps({ agent: async (input) => ({ files: [...wanted.map((path) => ({ path, keep: true, why: 'needed' })), ...input.files.map((x) => ({ path: x.path, keep: false, why: 'no' }))] }) }),
    );
    const all = [...uses.source, ...uses.instructions, ...uses.state];
    for (const path of wanted) expect(all).not.toContain(path);
    // Nor can it take out what the code opens, which the job would miss without noticing.
    expect(all).toEqual(expect.arrayContaining([join(f.job, 'check.py'), join(f.job, 'seen.json'), join(f.job, 'limits.csv'), join(f.shared, 'db.py')]));
    expect(all).not.toContain(join(f.shared, 'watering.md'));
  });

  it('gives the model the code it runs, and no key or secret file', async () => {
    const f = greenhouse();
    await takeInventoryWith(f.scheduleId, f.deps());
    const given = JSON.stringify(f.asked);
    expect(given).toContain('def query(project, sql)');
    expect(given).not.toContain(FAKE_KEY);
    expect(given).not.toContain('made-up-password-value-1');
    expect(given).not.toContain('private diary');
    expect(given).not.toContain('Example Road');
  });

  it('cannot be switched on when the check of what it uses fails', async () => {
    const f = greenhouse();
    const { blockers } = await takeInventoryWith(f.scheduleId, f.deps({ agent: async () => Promise.reject(new Error('signed out')) }));
    expect(blockers).toEqual(['The check of what it uses did not finish. Try again with Claude Code signed in on this Mac.']);
  });

  it('does not list a link or a hard link to something else', async () => {
    const f = greenhouse();
    for (const [name, make] of [['soft.csv', symlinkSync], ['hard.csv', linkSync]] as const) make(join(f.secrets, 'diary.md'), join(f.job, name));
    const check = join(f.job, 'check.py');
    writeFileSync(check, `${readFileSync(check, 'utf8')}\nopen(os.path.join(HERE, 'soft.csv'))\nopen(os.path.join(HERE, 'hard.csv'))\n`);
    const { uses, cannotFollow } = await takeInventoryWith(f.scheduleId, f.deps());
    expect(uses.source.filter((p) => /(soft|hard)\.csv$/.test(p))).toEqual([]);
    expect(cannotFollow.join('\n')).toContain('A link is never followed');
    expect(cannotFollow.join('\n')).toContain('A hard link can stand for any file');
  });

  it('cannot be switched on when the program itself holds a key', async () => {
    const f = greenhouse();
    const helpers = join(f.job, 'helpers.py');
    write(helpers, `TOKEN = '${FAKE_KEY}'\ndef line(x):\n    return str(x)\n`);
    const { uses, blockers } = await takeInventoryWith(f.scheduleId, f.deps());
    expect(uses.source).not.toContain(helpers);
    expect(blockers).toEqual([`${helpers} holds what looks like a Supabase key, so it is not sent. The job needs it.`]);
  });

  it('cannot be switched on before it has run here', async () => {
    const f = greenhouse();
    const task = getSchedule(f.scheduleId)!;
    const { blockers } = await takeInventoryWith(f.scheduleId, f.deps({ task: () => ({ ...task, runs: [], lastThreadId: null }) }));
    expect(blockers).toContain('Run it on this Mac first: what it uses is read from its runs');
  });

  it('flags an edit that reaches something new, and lets other edits through', async () => {
    const f = greenhouse();
    const deps = f.deps();
    const taken = await takeInventoryWith(f.scheduleId, deps);
    const task = getSchedule(f.scheduleId)!;
    expect(inventoryStale(taken, task, null)).toBe(false);
    expect(await inventoryChanges(f.scheduleId, taken, deps)).toEqual([]);

    const check = join(f.job, 'check.py');
    const before = readFileSync(check, 'utf8');
    writeFileSync(check, `${before}\nprint('a new line')\n`);
    expect(inventoryStale(taken, task, null)).toBe(true);
    expect(await inventoryChanges(f.scheduleId, taken, deps)).toEqual([]);

    write(join(f.job, 'weather.py'), 'import urllib.request\nurllib.request.urlopen("https://forecast.example.org/today")\n');
    writeFileSync(check, `${before}\nimport weather\ndb.query(PROJECT, "select count(*) from beds")\n`);
    const changes = await inventoryChanges(f.scheduleId, taken, deps);
    expect(changes).toContain(`Uses a new file: ${join(f.job, 'weather.py')}`);
    expect(changes).toContain('Reaches a new site: forecast.example.org');
    expect(changes).toContain('Sends a new query: select count(*) from beds');
    // It asks no model.
    expect(f.asked).toHaveLength(1);
  });
});

describe('a job beside folders it must not reach', () => {
  let made = 0;
  /** A made-up job under its own folder, run twice by `commands`, with anything else the runs did. */
  function job(files: Record<string, string>, commands: (root: string) => string, extra: MessagePart[] = []) {
    const home = macHome();
    const root = join(home, 'jobs', String((made += 1)));
    for (const [path, text] of Object.entries(files)) write(join(root, path), text);
    const cwd = join(home, 'scratch');
    mkdirSync(cwd, { recursive: true });
    const name = `Job ${made}`;
    const task = createSchedule({ name, prompt: 'Go.', when: { kind: 'every', every: '10m' }, createdBy: 'ui' });
    for (const n of [1, 2]) {
      const id = chat(`${name} ${n}`, cwd, [said('user', `[Scheduled: ${name}]\nGo.`), said('agent', 'ok', [tool('Bash', { command: commands(root) }), ...extra])]);
      recordScheduleRun(task.id, { lastThreadId: id });
    }
    const take = () => takeInventoryWith(task.id, greenhouse().deps());
    return { root, take };
  }
  const listed = async (take: () => ReturnType<typeof takeInventoryWith>) => {
    const inventory = await take();
    const { source, instructions, state } = inventory.uses;
    return { inventory, files: [...source, ...state, ...instructions] };
  };

  it('takes only the message a run sent for its reply', async () => {
    const growers = chat('Neighbours', macHome(), [said('user', 'Does this look ok to you?'), said('agent', 'Yes.', [tool('Read', { file_path: join(macHome(), 'private-notes', 'diary.md') })])]);
    write(join(macHome(), 'private-notes', 'diary.md'), 'made up\n');
    const { take } = job({ 'a/check.py': 'x = 1\n' }, (root) => `cd ${root}/a && python3 check.py`, [tool('mcp__sideboard__send_to_chat', { ref: growers, prompt: 'ok' })]);
    const { files } = await listed(take);
    expect(files.filter((p) => p.includes('private-notes'))).toEqual([]);
  });

  it('does not take a file its code only names, beside where it starts', async () => {
    const { root, take } = job(
      { 'dev/job/check.py': "OLD = '../taxes/2025.csv'\n", 'dev/taxes/2025.csv': 'private\n' },
      (at) => `cd ${at}/dev && python3 job/check.py`,
    );
    const { files, inventory } = await listed(take);
    // Where the run starts, which carries nothing by itself.
    expect(inventory.uses.folder).toBe(join(root, 'dev'));
    expect(files).toContain(join(root, 'dev', 'job', 'check.py'));
    expect(files.filter((p) => p.includes('taxes'))).toEqual([]);
  });

  it('does not list a key written without quotes, or show the model one this Mac holds', async () => {
    const { root, take } = job(
      { 'a/check.py': "open('db.ini')\nopen('limits.csv')\n", 'a/db.ini': 'password = Zq7mP2vX9kLr4TnB\n', 'a/limits.csv': 'bed,limit\n' },
      (at) => `cd ${at}/a && python3 check.py`,
    );
    const { files, inventory } = await listed(take);
    expect(files).toContain(join(root, 'a', 'limits.csv'));
    expect(files).not.toContain(join(root, 'a', 'db.ini'));
    expect(inventory.cannotFollow.join('\n')).toContain('db.ini holds what looks like a password or token');
  });

  it('says when it cannot follow what a launcher starts', async () => {
    const { take } = job({ 'a/pyproject.toml': '[project]\n' }, (at) => `cd ${at}/a && poetry run nightly`);
    const { inventory } = await listed(take);
    expect(inventory.cannotFollow.join('\n')).toContain('What poetry starts could not be followed');
  });
});
