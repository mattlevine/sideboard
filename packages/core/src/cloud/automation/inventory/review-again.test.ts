import { describe, expect, it } from 'vitest';
import { macHome } from '../mac-grant.js';
import { PROJECT_REF, chat, madeUpJob, tool, write, type Made } from './inventory-fixtures.js';
import type { TakenInventory } from './take-inventory.js';

const all = ({ uses }: TakenInventory) => [...uses.source, ...uses.instructions, ...uses.state];
const texts = (i: TakenInventory) => i.uses.queries.map((q) => q.text).sort();
const check = (files: Record<string, string>, options: Parameters<typeof madeUpJob>[2] = {}): Made => madeUpJob(files, (at) => `cd ${at}/a && python3 check.py`, options);
const script = (body: string): Made =>
  madeUpJob(
    {
      'a/check.mjs': `const REF = '${PROJECT_REF}';
async function post(text) {
  return fetch(\`https://api.supabase.com/v1/projects/\${REF}/database/query\`, { method: 'POST', body: JSON.stringify({ query: text }) });
}
${body}`,
    },
    (at) => `cd ${at}/a && node check.mjs`,
  );

const DB = `import json, urllib.request
def query(ref, sql):
    url = f"https://api.supabase.com/v1/projects/{ref}/database/query"
    urllib.request.urlopen(urllib.request.Request(url, data=json.dumps({"query": sql}).encode()))
`;
const HEAD = `import db\nREF = '${PROJECT_REF}'\n`;
const OFFSET = 'select id from pots';

describe('a query changed before it is sent', () => {
  const changes: Array<[string, string]> = [
    ['added to', `def run(sql):\n    sql = sql + ' limit 100'\n    db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['added to in place', `def run(sql):\n    sql += ' limit 100'\n    db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['rewritten by a call', `def run(sql):\n    sql = add_limit(sql)\n    db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['a reassigned loop item', `for q in ['${OFFSET}']:\n    q = q + ' limit 100'\n    db.query(REF, q)\n`],
    ['a loop item added to, passed to a helper', `def run(sql):\n    db.query(REF, sql)\nfor q in ['${OFFSET}']:\n    q += ' limit 100'\n    run(q)\n`],
    ['added to after a condition', `def run(sql, big=False):\n    if big: sql = sql + ' limit 100'\n    db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['annotated again', `def run(sql: str):\n    sql: str = sql + ' limit 100'\n    db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['taken by a with', `def run(sql):\n    with rewritten() as sql:\n        db.query(REF, sql)\nrun('${OFFSET}')\n`],
    ['a local name', `sql = '${OFFSET}'\nsql = add_limit(sql)\ndb.query(REF, sql)\n`],
    ['joined from a list that is added to', `parts = ['${OFFSET}']\nparts.append('limit 100')\ndb.query(REF, ' '.join(parts))\n`],
    ['an item of a list, added to in place', `QUERIES = ['${OFFSET}']\nQUERIES[0] += ' limit 100'\ndb.query(REF, QUERIES[0])\n`],
  ];

  it.each(changes)('is not listed as written when %s', async (_how, body) => {
    const inventory = await check({ 'a/db.py': DB, 'a/check.py': `${HEAD}${body}` }).take();
    expect(texts(inventory)).toEqual([]);
    expect(inventory.notCovered.join('\n')).toContain('sends a query that is built while it runs');
    expect(inventory.unchecked).toHaveLength(1);
  });

  it.each([
    ['added to', `async function run(sql) {\n  sql = sql + ' limit 100';\n  await post(sql);\n}\nawait run('${OFFSET}');\n`],
    ['added to in place', `async function run(sql) {\n  sql += ' limit 100';\n  await post(sql);\n}\nawait run('${OFFSET}');\n`],
    ['rewritten by a call', `async function run(sql) {\n  sql = addLimit(sql);\n  await post(sql);\n}\nawait run('${OFFSET}');\n`],
    ['a reassigned loop item', `for (let q of ['${OFFSET}']) {\n  q += ' limit 100';\n  await post(q);\n}\n`],
    ['reassigned inside a callback', `['${OFFSET}'].forEach((q) => {\n  q = q + ' limit 100'\n  post(q)\n});\n`],
    ['added to in the body', `const body = { query: '${OFFSET}' };\nbody.query += ' limit 100';\nawait fetch(\`https://api.supabase.com/v1/projects/\${REF}/database/query\`, { body: JSON.stringify(body) });\n`],
  ])('is not listed as written in a script when %s', async (how, body) => {
    const inventory = await script(body).take();
    expect(inventory.notCovered.join('\n')).toContain('sends a query that is built while it runs');
    // The dict's own text is still listed where only the added part cannot be told.
    if (how !== 'added to in the body') expect(texts(inventory)).toEqual([]);
  });

  it('lists the trimmed text where the trim always happens, and not where it may', async () => {
    const run = (trim: string) => check({ 'a/db.py': DB, 'a/check.py': `${HEAD}def run(sql, tidy):\n${trim}\n    db.query(REF, sql)\nrun("\\n ${OFFSET} \\n", 1)\n` }).take();
    expect(texts(await run('    sql = sql.strip()'))).toEqual([OFFSET]);
    const may = await run('    if tidy:\n        sql = sql.strip()');
    expect(texts(may)).toEqual([]);
    expect(may.unchecked).toHaveLength(1);
  });

  it('keeps one a trim leaves as it was, and reports a loop over a list that is added to', async () => {
    const kept = await check({ 'a/db.py': DB, 'a/check.py': `${HEAD}def run(sql):\n    sql = sql.strip()\n    db.query(REF, sql)\nrun('${OFFSET}')\n` }).take();
    expect(texts(kept)).toEqual([OFFSET]);
    expect(kept.unchecked).toEqual([]);
    const added = await check({ 'a/db.py': DB, 'a/check.py': `${HEAD}QUERIES = ['${OFFSET}']\nQUERIES.append(more())\nfor q in QUERIES:\n    db.query(REF, q)\n` }).take();
    expect(texts(added)).toEqual([OFFSET]);
    expect(added.unchecked).toHaveLength(1);
  });
});

describe('a join over a generator', () => {
  const joined = `','.join("'%s'" % i for i in IPS)`;
  const run = (body: string) => check({ 'a/db.py': DB, 'a/check.py': `${HEAD}IPS = ('10.0.0.1', '10.0.0.2')\ni = 0\ni += 1\n${body}\n` }).take();
  const sent = "select id from pots where ip in ('10.0.0.1','10.0.0.2')";

  it.each([
    ['filled in with %', `db.query(REF, "select id from pots where ip in (%s)" % ${joined})`],
    ['put in by format', `db.query(REF, "select id from pots where ip in ({})".format(${joined}))`],
    ['added', `db.query(REF, "select id from pots where ip in (" + ${joined} + ")")`],
    ['kept under a name', `LIST = ${joined}\ndb.query(REF, f"select id from pots where ip in ({LIST})")`],
    ['inside an f-string', `db.query(REF, f"select id from pots where ip in ({${joined}})")`],
    ['a list inside an f-string', `db.query(REF, f"select id from pots where ip in ({','.join([f"'{a}'" for a in IPS])})")`],
    ['in a function', `def look():\n    db.query(REF, "select id from pots where ip in (%s)" % ${joined})\nlook()`],
  ])('is listed as sent when %s', async (_how, body) => {
    const inventory = await run(body);
    expect(texts(inventory)).toEqual([sent]);
    expect(inventory.unchecked).toEqual([]);
  });

  it.each([
    ['only some items come out', `','.join(i for i in IPS if keep(i))`],
    ['the items are not written out', `','.join(i for i in addresses())`],
    ['it is a set, whose order changes', `','.join({'a', 'b'})`],
    ['the list is added to', `','.join(i for i in MORE)`],
  ])('is not listed when %s', async (_how, expression) => {
    const inventory = await run(`MORE = ['a']\nMORE.append(extra())\ndb.query(REF, "select id from pots where ip in (%s)" % ${expression})`);
    expect(texts(inventory)).toEqual([]);
    expect(inventory.unchecked).toHaveLength(1);
  });

  it('takes whole numbers, and names inside a helper’s argument', async () => {
    const inventory = await run("def look(column):\n    db.query(REF, f\"select {column} from pots where bed in ({','.join(str(n) for n in (3, 4))})\")\nlook('id')");
    expect(texts(inventory)).toEqual(['select id from pots where bed in (3,4)']);
  });
});

describe('queries the run would go without', () => {
  const body = `${HEAD}from datetime import date\ndb.query(REF, '${OFFSET}')\ndb.query(REF, f"select id from visits where day = '{date.today()}'")\n`;

  it('block until the person accepts each one, and stay accepted when the line moves', async () => {
    const { take, root } = check({ 'a/db.py': DB, 'a/check.py': body });
    const before = await take();
    expect(before.unchecked.map((u) => u.what)).toEqual(['check.py line 5 sends a query that is built while it runs']);
    expect(before.asks).toEqual([expect.objectContaining({ kind: 'unchecked', queries: before.unchecked })]);
    expect(before.blockers).toEqual(['Some database queries of its job would not be sent in the cloud: accept that to switch it on']);
    const accepted = before.unchecked.map((u) => u.id);
    expect((await take({ accepted })).blockers).toEqual([]);
    write(`${root}/a/check.py`, `# moved\n${body}`);
    expect((await take({ accepted })).blockers).toEqual([]);
    write(`${root}/a/check.py`, `${body}db.query(REF, "select " + column() + " from pots")\n`);
    expect((await take({ accepted })).blockers).toHaveLength(1);
  });

  it('leave a query no code uses as a note', async () => {
    const inventory = await check({ 'a/db.py': DB, 'a/check.py': `${HEAD}OLD = 'select id from sheds'\ndb.query(REF, '${OFFSET}')\n` }).take();
    expect(inventory.notCovered.join('\n')).toContain('holds a query no code uses');
    expect(inventory.unchecked).toEqual([]);
    expect(inventory.blockers).toEqual([]);
  });
});

describe('log reads', () => {
  const logs = `import json, urllib.request
from datetime import datetime
REF = '${PROJECT_REF}'
BASE = f"https://api.supabase.com/v1/projects/{REF}"
ERRORS = """
select timestamp, event_message from postgres_logs
cross join unnest(metadata) as m
where regexp_contains(event_message, 'timeout') limit 5
"""
def logs(sql):
    urllib.request.urlopen(urllib.request.Request(BASE + "/analytics/endpoints/logs.all", data=json.dumps({"query": sql}).encode()))
def recent(sql):
    urllib.request.urlopen(f"{BASE}/analytics/endpoints/logs.all?sql={sql}")
logs(ERRORS)
logs("select count(*) from edge_logs")
logs("select event_message from logs where source = 'auth_logs'")
recent(f"select id from function_edge_logs where timestamp > '{datetime.now()}'")
`;

  it('are not read as database queries, alone or beside them', async () => {
    const alone = await check({ 'a/check.py': logs }).take();
    expect(texts(alone)).toEqual([]);
    expect(alone.asks).toEqual([]);
    expect(alone.notCovered).toEqual([]);
    expect(alone.blockers).toEqual([]);
    expect(alone.uses.limits?.supabase?.projects).toEqual([PROJECT_REF]);
    const beside = await check({ 'a/db.py': DB, 'a/check.py': `${logs}import db\ndb.query(REF, '${OFFSET}')\n` }).take();
    expect(texts(beside)).toEqual([OFFSET]);
    expect(beside.asks).toEqual([]);
    expect(beside.notCovered).toEqual([]);
    expect(beside.blockers).toEqual([]);
  });

  it('are told apart where one helper calls both endpoints', async () => {
    const inventory = await check({
      'a/check.py': `import json, urllib.request
def api(path, body):
    urllib.request.urlopen(urllib.request.Request("https://api.supabase.com/v1/projects/${PROJECT_REF}" + path, data=json.dumps(body).encode()))
api("/database/query", {"query": "${OFFSET}"})
api("/analytics/endpoints/logs.all", {"query": "select id from edge_logs"})
`,
    }).take();
    expect(texts(inventory)).toEqual([OFFSET]);
  });
});

describe('Vercel as the CLI is told it', () => {
  const ask = (slug: string | null, allProjects: boolean) => expect.objectContaining({ kind: 'vercel', teamSlug: slug, allProjects, teamId: null, projects: [] });

  it('returns the team’s name and that it reads all projects, to confirm, from any place it is written', async () => {
    const places: Made[] = [
      madeUpJob({ 'a/notes.txt': 'x' }, () => 'vercel -S made-up-nursery metrics vercel.request.count --all'),
      madeUpJob({ 'a/run.sh': '#!/bin/sh\nTEAM=made-up-nursery\nnpx vercel metrics x --scope="$TEAM" --all\n' }, (at) => `${at}/a/run.sh`),
      check({ 'a/check.py': "import subprocess\nTEAM = 'made-up-nursery'\ndef read(metric):\n    subprocess.run(['vercel', '-S', TEAM, 'metrics', metric, '--all'])\nread(name())\n" }),
      check({ 'a/check.py': "import os\nTEAM = 'made-up-nursery'\nos.system(f'vercel -S {TEAM} metrics {name()} --all')\n" }),
      check({ 'a/check.py': "import subprocess\nTEAM = 'made-up-nursery'\ndef vercel(*args):\n    subprocess.run(['vercel', '--scope', TEAM, *args])\nvercel('metrics', 'x', '--all')\n" }),
    ];
    for (const [n, job] of places.entries()) {
      const inventory = await job.take();
      expect(inventory.asks, `place ${n}`).toEqual([ask('made-up-nursery', true)]);
      expect(inventory.blockers, `place ${n}`).toContain('It uses Vercel: choose its team and projects');
      expect(inventory.cannotFollow.join('\n'), `place ${n}`).not.toContain('UNKNOWN');
    }
    const after = await places[0]!.take({ vercel: { teamId: 'team_madeUpNursery01', projects: ['prj_madeUpPots0001'] } });
    expect(after.uses.limits?.vercel).toMatchObject({ teamId: 'team_madeUpNursery01' });
    expect(after.blockers).toEqual([]);
    // The approval is not to read as the whole team.
    expect(after.cannotFollow).toContain('It asks Vercel for all projects: the run reads only the 1 chosen');
  });

  it('says how many projects a run leaves out past the most it takes', async () => {
    const ids = Array.from({ length: 53 }, (_, i) => `prj_madeUpPots${String(i).padStart(4, '0')}`);
    const job = madeUpJob({ 'a/notes.txt': 'x' }, () => 'vercel -S made-up-nursery metrics vercel.request.count --all');
    const note = 'It has 53 Vercel projects and a run takes 50: the run cannot read the other 3';
    const picked = await job.take({ vercel: { teamId: 'team_madeUpNursery01', projects: ids } });
    expect(picked.uses.limits?.vercel?.projects).toEqual(ids.slice(0, 50));
    expect(picked.cannotFollow).toContain(note);
    // The same when they are only offered to choose from.
    const offered = await check({ 'a/check.py': `import os\nPROJECTS = ${JSON.stringify(ids)}\nos.system('vercel -S made-up-nursery logs')\n` }).take();
    expect(offered.asks).toEqual([expect.objectContaining({ kind: 'vercel', projects: ids.slice(0, 50) })]);
    expect(offered.cannotFollow).toContain(note);
  });

  it('is not read into a sentence that names Vercel', async () => {
    const inventory = await check({ 'a/check.py': "print('Check vercel logs if this fails')\nprint('see vercel docs')\n" }).take();
    expect(inventory.asks).toEqual([]);
    expect(inventory.blockers).toEqual([]);
  });

  it('does not take a link over the team the CLI is told', async () => {
    const { take } = check({ 'a/check.py': "import os\nos.system('vercel -S made-up-nursery logs')\n", 'a/.vercel/project.json': '{"orgId":"team_madeUpOther001","projectId":"prj_madeUpPots0001"}' });
    const inventory = await take();
    expect(inventory.uses.limits?.vercel).toBeUndefined();
    expect(inventory.asks).toEqual([expect.objectContaining({ teamSlug: 'made-up-nursery', allProjects: false, teamId: null, projects: ['prj_madeUpPots0001'] })]);
  });
});

describe('what a run may carry, a word not told, and a chat named after “skip”', () => {
  it('does not count a file the check leaves out against the caps', async () => {
    const big = write(`${macHome()}/jobs/big-peek.txt`, 'x'.repeat(5 * 1024 * 1024));
    const { take } = check({ 'a/check.py': 'a = 1\n' }, { extra: [tool('Read', { file_path: big })] });
    const inventory = await take(undefined, { agent: async (input) => ({ files: input.files.map((f) => ({ path: f.path, keep: f.path !== big, why: 'no' })) }) });
    expect(inventory.blockers).toEqual([]);
    expect(all(inventory)).not.toContain(big);
    expect(inventory.cannotFollow.join('\n')).toContain(`Left out: ${big}`);
  });

  it('reports nothing about the stand-in for a word it cannot tell', async () => {
    const inventory = await check({ 'a/check.py': "import subprocess\nsubprocess.run(['curl', '-s', address()])\n" }).take();
    expect(JSON.stringify(inventory)).not.toMatch(/UNKNOWN|…/);
  });

  it('finds the chat when something else is skipped, and says so when it is refused', async () => {
    for (const words of ['Skip the summary and post to chat', 'Skip the summary, post to chat', 'Do not write a report but send what is dry to chat']) {
      const id = chat('Nursery inbox', macHome(), []);
      const inventory = await check({ 'a/check.py': 'a = 1\n' }, { prompt: () => `${words} \`${id}\`.` }).take();
      expect(inventory.uses.postsTo?.chatId, words).toBe(id);
    }
    for (const words of ['Never post to chat', 'Do not, under any circumstances, post to chat', 'Skip the summary and do not post to chat']) {
      const id = chat('Old inbox', macHome(), []);
      const inventory = await check({ 'a/check.py': 'a = 1\n' }, { prompt: () => `${words} \`${id}\`.` }).take();
      expect(inventory.uses.postsTo, words).toBeNull();
      expect(inventory.cannotFollow.join('\n'), words).toContain('where it says not to post, so no chat is set');
    }
  });
});
