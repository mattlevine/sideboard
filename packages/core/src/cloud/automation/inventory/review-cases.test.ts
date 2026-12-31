import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getSchedule } from '../../../store/schedules.js';
import { macHome } from '../mac-grant.js';
import { INVENTORY_AGENT_ARGS } from './agent-pass.js';
import { PROJECT_REF, chat, madeUpJob, tool, write, type Made } from './inventory-fixtures.js';
import { queryProblem } from './read-only-sql.js';
import { inventoryStale, type TakenInventory } from './take-inventory.js';

const all = ({ uses }: TakenInventory) => [...uses.source, ...uses.instructions, ...uses.state];
const texts = (i: TakenInventory) => i.uses.queries.map((q) => q.text).sort();
const inFolder = (folder: string) => (at: string) => `cd ${at}/${folder} && python3 check.py`;
const check = (files: Record<string, string>, options: Parameters<typeof madeUpJob>[2] = {}): Made => madeUpJob(files, inFolder('a'), options);

/** Posts a query to the project its first argument names. */
const DB = `import json, urllib.request
def query(ref, sql):
    url = f"https://api.supabase.com/v1/projects/{ref}/database/query"
    urllib.request.urlopen(urllib.request.Request(url, data=json.dumps({"query": sql}).encode()))
`;
const CONFIG = `REF = '${PROJECT_REF}'\nROOMS = ('north', 'south')\n`;

describe('queries across files, loops and calls', () => {
  it('follows a constant from another file, a loop over a literal and a helper’s argument', async () => {
    const { take } = check({
      'a/db.py': DB,
      'a/config.py': CONFIG,
      'a/check.py': `from config import REF, ROOMS
import config
import db

CHECKS = [('low', 'select id from pots where water < 1'), ('high', 'select id from pots where water > 9')]
BY_NAME = {'lamps': 'select id from lamps', 'fans': 'select id from fans'}

def count(table, ref=REF):
    db.query(ref, f"select count(*) from {table}")

for room in ROOMS:
    count(room)
for name, sql in CHECKS:
    db.query(config.REF, sql)
for name, sql in BY_NAME.items():
    db.query(REF, sql)
db.query(REF, "select %s from {}".format('heat') % 'peak')
[db.query(REF, "select id from " + t + "_log") for t in config.ROOMS]
`,
    });
    const inventory = await take();
    expect(texts(inventory)).toEqual(
      [
        'select count(*) from north',
        'select count(*) from south',
        'select id from fans',
        'select id from lamps',
        'select id from north_log',
        'select id from pots where water < 1',
        'select id from pots where water > 9',
        'select id from south_log',
        'select peak from heat',
      ].sort(),
    );
    expect(inventory.uses.queries.every((q) => q.project === PROJECT_REF)).toBe(true);
    expect(inventory.notCovered).toEqual([]);
    expect(inventory.blockers).toEqual([]);
  });

  it('follows the same in a script', async () => {
    const { take } = madeUpJob(
      {
        'a/config.mjs': `export const REF = '${PROJECT_REF}';\nexport const ROOMS = ['north', 'south'];\n`,
        'a/check.mjs': `import { REF, ROOMS } from './config.mjs';
async function sql(text) {
  return fetch(\`https://api.supabase.com/v1/projects/\${REF}/database/query\`, { method: 'POST', body: JSON.stringify({ query: text }) });
}
for (const room of ROOMS) await sql(\`select id from \${room}\`);
await Promise.all(Object.entries({ a: 'fans' }).map(([key, table]) => sql(\`select count(*) from \${table}\`)));
`,
      },
      (at) => `cd ${at}/a && node check.mjs`,
    );
    expect(texts(await take())).toEqual(['select count(*) from fans', 'select id from north', 'select id from south']);
  });

  it('asks the person for the project when the code does not name it', async () => {
    const { take } = check({
      'a/db.py': DB,
      'a/check.py': "import os\nimport db\ndb.query(os.environ['POTS_REF'], 'select id from pots')\n",
    });
    const before = await take();
    expect(before.uses.queries).toEqual([]);
    expect(before.asks.map((a) => a.kind)).toEqual(['supabase-project', 'unchecked']);
    const after = await take({ supabaseProject: PROJECT_REF });
    expect(after.uses.queries).toEqual([{ project: PROJECT_REF, text: 'select id from pots' }]);
    expect(after.blockers).toEqual([]);
  });

  it('lists a query calling the project’s own function only once the person allows it', async () => {
    const { take } = check({
      'a/db.py': DB,
      'a/check.py': `import db\ndb.query('${PROJECT_REF}', 'select id, pot_health(id) as health from pots')\ndb.query('${PROJECT_REF}', "select net.http_post('https://example.org')")\n`,
    });
    const before = await take();
    expect(before.uses.queries).toEqual([]);
    expect(before.asks[0]).toMatchObject({ kind: 'functions', queries: [{ project: PROJECT_REF, text: 'select id, pot_health(id) as health from pots', calls: ['pot_health'] }] });
    expect(before.unchecked).toHaveLength(2);
    const after = await take({ functions: ['pot_health', 'net.http_post'] });
    expect(texts(after)).toEqual(['select id, pot_health(id) as health from pots']);
    expect(after.notCovered.join('\n')).toContain('net.http_post()');
  });

  it('does not take a call after a comma for a list of column names', () => {
    for (const sql of ['select id, purge_old_rows() as n from t', 'select id, delete_account(id) as ok from t', 'select a, "Purge"(a) as materialized from t', 'select (1), wipe(x) as y from t']) {
      expect(queryProblem(sql), sql).not.toBeNull();
    }
    for (const sql of ['with a as (select 1), b (x) as materialized (select 2) select x from b', 'select * from (values (1, 2)) as v (a, b)']) expect(queryProblem(sql), sql).toBeNull();
  });
});

describe('Vercel ids', () => {
  const code = "import os, urllib.request\nos.environ['VERCEL_TOKEN']\nurllib.request.urlopen('https://api-pots.vercel.com/v1/x')\n";

  it('asks for them, offering what past runs printed, and takes the answer', async () => {
    const { take } = check({ 'a/check.py': code }, { extra: [{ ...(tool('Bash', { command: 'vercel project ls' }) as object), result: 'prj_madeUpPots0001 team_madeUpNursery01' } as never] });
    const before = await take();
    expect(before.blockers).toContain('It uses Vercel: choose its team and projects');
    expect(before.asks).toEqual([expect.objectContaining({ kind: 'vercel', teamId: 'team_madeUpNursery01', projects: ['prj_madeUpPots0001'] })]);
    const after = await take({ vercel: { teamId: 'team_madeUpNursery01', projects: ['prj_madeUpPots0001'] } });
    expect(after.uses.limits?.vercel).toMatchObject({ teamId: 'team_madeUpNursery01', projects: ['prj_madeUpPots0001'] });
    expect(after.blockers).toEqual([]);
    // A name the connection answers to is not an ordinary site.
    expect(after.uses.network).toEqual({ mode: 'sealed', hosts: [] });
  });

  it('reads the link the CLI keeps in the job’s folder, and does not send it', async () => {
    const { take, root } = check({ 'a/check.py': code, 'a/.vercel/project.json': '{"orgId":"team_madeUpNursery01","projectId":"prj_madeUpPots0001"}' });
    const inventory = await take();
    expect(inventory.uses.limits?.vercel).toMatchObject({ teamId: 'team_madeUpNursery01', projects: ['prj_madeUpPots0001'] });
    expect(all(inventory)).toEqual([join(root, 'a', 'check.py')]);
    expect(inventory.reasons.find((r) => r.item === 'vercel')?.why).toContain(join(root, 'a', '.vercel', 'project.json'));
  });

  it('treats Supabase’s other name as the connection too', async () => {
    const { take } = check({ 'a/check.py': `import urllib.request\nurllib.request.urlopen('https://api.supabase.io/v1/projects/${PROJECT_REF}/database/query')\n` });
    const inventory = await take();
    expect(inventory.uses.limits?.supabase?.projects).toEqual([PROJECT_REF]);
    expect(inventory.uses.network).toEqual({ mode: 'sealed', hosts: [] });
  });
});

describe('the chat a run posts to', () => {
  const inbox = () => chat('Nursery inbox', macHome(), []);

  it('is found by a plain id in the prompt or the code', async () => {
    const one = inbox();
    const byPrompt = await check({ 'a/check.py': 'x = 1\n' }, { prompt: () => `Send what is dry with send_to_chat ${one}.` }).take();
    expect(byPrompt.uses.postsTo?.chatId).toBe(one);
    const two = inbox();
    const byCode = await check({ 'a/check.py': `SEND_TO = '${two}'\n` }).take();
    expect(byCode.uses.postsTo?.chatId).toBe(two);
  });

  it('blocks, and asks, when the chat cannot be told', async () => {
    const { take } = check({ 'a/check.py': 'x = 1\n' }, { prompt: () => 'Post dry pots to the chat 00000000-0000-4000-8000-000000000000.' });
    const before = await take();
    expect(before.uses.postsTo).toBeNull();
    expect(before.cannotFollow.join('\n')).toContain('00000000-0000-4000-8000-000000000000) that is not on this Mac');
    expect(before.blockers).toContain('It posts to a chat, and which one could not be told');
    expect(before.asks.map((a) => a.kind)).toEqual(['post-chat']);
    const picked = inbox();
    const after = await take({ postChatId: picked });
    expect(after.uses.postsTo?.chatId).toBe(picked);
    expect(after.blockers).toEqual([]);
  });
});

describe('programs the code starts', () => {
  const other = `import db\ndb.query('${PROJECT_REF}', 'select id from fans')\n`;

  it('are followed however they are started, with their queries', async () => {
    const { take, root } = check({
      'a/db.py': DB,
      'a/other.py': other,
      'a/deep.py': other.replace('fans', 'lamps'),
      'a/listed.py': other.replace('fans', 'vents'),
      'a/check.py': `import os, sys, subprocess as sp
from subprocess import run
HERE = os.path.dirname(__file__)
os.system('python3 other.py')
run([sys.executable, os.path.join(HERE, 'deep.py')], check=True)
for name in ['listed.py']:
    sp.check_call(['python3', name], cwd=HERE)
`,
    });
    const inventory = await take();
    expect(all(inventory).sort()).toEqual(['check.py', 'db.py', 'deep.py', 'listed.py', 'other.py'].map((n) => join(root, 'a', n)));
    expect(texts(inventory)).toEqual(['select id from fans', 'select id from lamps', 'select id from vents']);
    expect(inventory.blockers).toEqual([]);
  });

  it('block when which script cannot be told', async () => {
    const { take } = check({ 'a/check.py': "import subprocess, sys, os\nsubprocess.run([sys.executable, os.environ['STEP']])\n" });
    expect((await take()).blockers.join('\n')).toContain('check.py starts a script whose name could not be told');
  });

  it('are found from a shell script’s own folder', async () => {
    const { take, root } = madeUpJob(
      { 'a/run.sh': '#!/bin/bash\nDIR="$(cd "$(dirname "$0")" && pwd)"\npython3 "$DIR/x.py"\npython3 "$(dirname "$0")/y.py"\nPY=python3\n$PY ${0%/*}/z.py\n', 'a/x.py': 'a = 1\n', 'a/y.py': 'a = 1\n', 'a/z.py': 'a = 1\n' },
      (at) => `${at}/a/run.sh`,
    );
    const inventory = await take();
    expect(all(inventory).sort()).toEqual(['run.sh', 'x.py', 'y.py', 'z.py'].map((n) => join(root, 'a', n)));
    expect(inventory.blockers).toEqual([]);
  });

  it('block when a shell script names one that cannot be told', async () => {
    const { take } = madeUpJob({ 'a/run.sh': '#!/bin/bash\nDIR="$(find_it)"\npython3 "$DIR/x.py"\n' }, (at) => `${at}/a/run.sh`);
    expect((await take()).blockers.join('\n')).toContain('run.sh starts a script whose name could not be told');
  });
});

describe('nothing from outside the job’s folder that it does not use', () => {
  it('does not run a script for being named near the word “run”, or list one it is told to leave', async () => {
    const { take, root } = check(
      {
        'a/check.py': 'a = 1\n',
        'a/private.txt': 'made up\n',
        'b/tidy.py': "open('../b/ledger.csv')\n",
        'b/ledger.csv': 'made up\n',
      },
      { prompt: (at) => `Each run, check the pots. Notes about ${at}/b/tidy.py are kept by someone else. Never read ${at}/a/private.txt.` },
    );
    const inventory = await take(undefined, { agent: async (input) => ({ files: input.files.map((f) => ({ path: f.path, keep: !f.path.endsWith('tidy.py'), why: 'no' })) }) });
    expect(all(inventory)).toEqual([join(root, 'a', 'check.py')]);
    expect(inventory.cannotFollow.join('\n')).toContain(`leave ${join(root, 'a', 'private.txt')} alone`);
  });

  it('takes from a sibling helper only what it uses', async () => {
    const { take, root } = madeUpJob(
      {
        'a/check.py': 'a = 1\n',
        'shared/report.py': "OLD = 'ledger.csv'\nopen('../shared/rooms.csv')\n",
        'shared/ledger.csv': 'made up\n',
        'shared/rooms.csv': 'north\n',
      },
      (at) => `cd ${at}/a && python3 check.py && python3 ../shared/report.py`,
    );
    const inventory = await take();
    expect(all(inventory).sort()).toEqual([join(root, 'a', 'check.py'), join(root, 'shared', 'report.py'), join(root, 'shared', 'rooms.csv')].sort());
  });

  it('leaves out a file only seen in passing that the check does not speak of', async () => {
    const { take, root } = check({ 'a/check.py': 'a = 1\n', 'b/notes.md': 'made up\n' }, { extra: [tool('Read', { file_path: join(macHome(), 'jobs', 'peek.md') })] });
    write(join(macHome(), 'jobs', 'peek.md'), 'made up\n');
    const inventory = await take(undefined, { agent: async () => ({ files: [] }) });
    expect(all(inventory)).toEqual([join(root, 'a', 'check.py')]);
    expect(inventory.cannotFollow.join('\n')).toContain('peek.md (the check did not keep it)');
  });

  it('shows instructions from outside the folder apart, and lets the person remove them', async () => {
    const global = write(join(macHome(), '.claude', 'CLAUDE.md'), 'Keep answers short. @more.md\n');
    const more = write(join(macHome(), '.claude', 'more.md'), 'More.\n');
    const { take, root } = check({ 'a/check.py': 'a = 1\n', 'a/CLAUDE.md': 'Water at dusk.\n' }, { prompt: () => 'Go.' });
    const before = await take();
    expect(before.outsideInstructions.sort()).toEqual([global, more].sort());
    const after = await take({ without: [global, join(root, 'a', 'CLAUDE.md')] });
    expect(after.outsideInstructions).toEqual([]);
    // One of the job's own folder stays.
    expect(after.uses.instructions.filter((p) => p.startsWith(root))).toEqual(before.uses.instructions.filter((p) => p.startsWith(root)));
    writeFileSync(global, '');
  });
});

describe('keys, transcripts and re-checking', () => {
  const TOKEN = 'Zq7mP2vX9kLr4TnB8wYc3dFg';

  it('fixes no command that carries a key', async () => {
    for (const argument of [`--token ${TOKEN}`, `--api-key=${TOKEN}`, TOKEN]) {
      const { take } = madeUpJob({ 'a/check.py': 'a = 1\n' }, (at) => `cd ${at}/a && python3 check.py ${argument}`);
      const inventory = await take();
      expect(inventory.uses.command, argument).toBeNull();
      expect(JSON.stringify(inventory.uses)).not.toContain(TOKEN);
    }
  });

  it('keeps no query text in what it remembers', async () => {
    const { take } = check({ 'a/db.py': DB, 'a/check.py': `import db\nPASSWORD = 'made-up-pass-99x'\ndb.query('${PROJECT_REF}', "select id from pots where key = '" + PASSWORD + "'")\n` });
    const inventory = await take();
    expect(JSON.stringify(inventory)).not.toContain('made-up-pass-99x');
  });

  it('keeps no transcript of the job’s code', () => {
    expect(INVENTORY_AGENT_ARGS).toContain('--no-session-persistence');
  });

  it('is not stale because a run wrote its state', async () => {
    const { take, root, id } = check({ 'a/check.py': "open('tally.json', 'w')\nopen('tally.json')\nopen('journal.log', 'a')\n", 'a/tally.json': '[]\n', 'a/journal.log': '' });
    const inventory = await take();
    writeFileSync(join(root, 'a', 'tally.json'), '[1]\n');
    appendFileSync(join(root, 'a', 'journal.log'), 'dry\n');
    expect(inventoryStale(inventory, getSchedule(id)!, null)).toBe(false);
    appendFileSync(join(root, 'a', 'check.py'), '\n');
    expect(inventoryStale(inventory, getSchedule(id)!, null)).toBe(true);
  });

  it('says how many past runs could not be read', async () => {
    const { take, id } = check({ 'a/check.py': 'a = 1\n' });
    const task = getSchedule(id)!;
    const runs = [...task.runs, { at: new Date().toISOString(), threadId: 'gone-1' }, { at: new Date().toISOString(), threadId: 'gone-2' }];
    const inventory = await take(undefined, { task: () => ({ ...task, runs }) });
    expect(inventory.cannotFollow.join('\n')).toContain('2 past runs could not be read');
  });

});
