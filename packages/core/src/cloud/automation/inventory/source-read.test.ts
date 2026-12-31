import { describe, expect, it } from 'vitest';
import { proposalPrompt, parseProposal } from './agent-pass.js';
import { secretContentProblem } from './secret-content.js';
import { shellCommands } from './shell-words.js';
import { readSources } from './source-facts.js';
import { languageOf } from './source-lex.js';
import { SourceFile } from './source-model.js';
import { queryProblem } from './read-only-sql.js';
import { readQueries } from './source-queries.js';

const HOME = '/Users/someone';
const at = { home: HOME, cwd: `${HOME}/job` };
const source = (name: string, text: string) => new SourceFile(`${HOME}/job/${name}`, text, languageOf(name)!, at);
const REF = 'abcdefghijklmnopqrst';
const texts = (files: SourceFile[]) => readQueries(files, new Set()).queries.map((q) => q.text);

describe('reading queries without running the code', () => {
  const sender = `def send(sql, ref='x'):\n    post("https://api.supabase.com/v1/projects/${REF}/database/query", {"query": sql})\n`;

  it('gives the text the program would send', () => {
    const files = [
      source(
        'a.py',
        `${sender}
send("select a " "from t")
send(("select b\\tfrom t"
      " where x = 'y'"))
send(r"select c from t where d ~ '\\d'")
WIDE = """
select e
from t
"""
send(WIDE.strip())
TABLE = 'beds'
send(f"select f from {TABLE}")
`,
      ),
    ];
    expect(texts(files).sort()).toEqual(['select a from t', "select b\tfrom t where x = 'y'", "select c from t where d ~ '\\d'", 'select e\nfrom t', 'select f from beds']);
  });

  it('follows a helper that passes the query on, in another file', () => {
    const files = [
      source('db.py', sender),
      source('job.py', 'import db\ndef count(q):\n    return db.send(q)\ncount("select count(*) from t")\n'),
    ];
    expect(readQueries(files, new Set()).queries).toEqual([{ project: REF, text: 'select count(*) from t' }]);
  });

  it('reads a script’s request body and reports what is built while it runs', () => {
    const files = [
      source(
        'report.mjs',
        `// select ignored from comment
const BASE = 'https://api.supabase.com/v1/projects';
async function sql(ref, text) {
  return fetch(\`\${BASE}/\${ref}/database/query\`, { method: 'POST', body: JSON.stringify({ query: text }) });
}
const REF = '${REF}';
await sql(REF, \`select day, total
from spend\`);
const since = new Date().toISOString();
await sql(REF, \`select * from spend where day > '\${since}'\`);
`,
      ),
    ];
    const read = readQueries(files, new Set());
    expect(read.queries).toEqual([{ project: REF, text: 'select day, total\nfrom spend' }]);
    expect(read.notCovered).toEqual(['report.mjs line 10 sends a query that is built while it runs']);
  });

  it('reports a query it cannot tell, however it is put together', () => {
    for (const call of ['send("select a from t where id = %s" % i)', 'send("select a from t where id = " + i)', 'send("select a from {}".format(i))', 'send(build())']) {
      const read = readQueries([source('a.py', `${sender}${call}\n`)], new Set());
      expect(read.queries, call).toEqual([]);
      expect(read.notCovered, call).toHaveLength(1);
    }
  });

  it('never lists a base query that is then added to', () => {
    for (const code of ['q = "select * from t"\nq += " where id = 1"\nsend(q)', 'send(head + "select * from t")', 'BASE = "select * from t"\nsend(BASE + tail())']) {
      expect(readQueries([source('a.py', `${sender}${code}\n`)], new Set()).queries, code).toEqual([]);
    }
  });

  const url = `U = "https://api.supabase.com/v1/projects/${REF}/database/query"\n`;
  const posts = (body: string) => readQueries([source('a.py', `${url}${body}\n`)], new Set());

  it('never lists the value a name had before it was changed', () => {
    for (const code of [
      "q = 'select * from t'\nif x: q += ' where id = 1'\npost(U, json={'query': q})",
      "q = 'select * from t'\ndef setup():\n    global q\n    q = build()\ndef go():\n    post(U, json={'query': q})",
      "q = 'select * from t'\nn, q = 1, build()\npost(U, json={'query': q})",
      "def go(cols):\n    post(U, json=dict(query=', '.join(cols)))",
    ]) {
      const read = posts(code);
      expect(read.queries, code).toEqual([]);
      expect(read.notCovered.length, code).toBeGreaterThan(0);
    }
  });

  it('never guesses a project that is passed and cannot be told', () => {
    const files = [
      source('db.py', sender.replace(`projects/${REF}`, 'projects/{ref}').replace("ref='x'", 'ref').replace('"https', 'f"https')),
      source('job.py', `import os\nimport db\ndb.send('select 1 from a', '${REF}')\ndb.send('select * from payroll', os.environ['OTHER'])\n`),
    ];
    const read = readQueries(files, new Set());
    expect(read.queries).toEqual([{ project: REF, text: 'select 1 from a' }]);
    expect(read.notCovered).toEqual(['Which project the query at job.py line 4 is sent to could not be told']);
  });

  it('leaves out a query no code uses', () => {
    const read = posts("EXAMPLES = ['select * from payroll']\nLIVE = {'beds': 'select id from beds'}\npost(U, json={'query': LIVE['beds']})");
    expect(read.queries.map((q) => q.text)).toEqual(['select id from beds']);
    expect(read.notCovered).toContain('a.py line 2 holds a query no code uses, so it is left out');
  });

  it('is not fooled by how a change is written', () => {
    for (const sql of [
      `select 1 as "a'"; delete from t --'`,
      `select E'\\''; delete from t; --'`,
      `select $a$'$a$; delete from t; select '1'`,
      `select 1 /* /* */ ' */; delete from t; --'`,
      'select 1 --\r; delete from t',
      `select net/**/.http_post('https://example.org', '{}')`,
      `select set_config/**/('role', 'postgres', false)`,
      `select nextval/**/('bed_id_seq')`,
      'select purge_old_rows()',
      'select public.count(1)',
    ]) {
      expect(queryProblem(sql), sql).not.toBeNull();
    }
    for (const sql of ['with a (x) as (select 1) select pg_catalog.count(x) from a', "select coalesce(max(day), now()) from t where id in (select id from u) and note <> 'delete ('"]) {
      expect(queryProblem(sql), sql).toBeNull();
    }
  });

  it('lists only what reads', () => {
    for (const sql of [
      'delete from t',
      'select 1; drop table t',
      'with x as (delete from t returning *) select * from x',
      'select * into copy_of from t',
      "select http_get('https://example.org')",
      "select net.http_post('https://example.org')",
      'select "net".http_post(1)',
      'select cron.schedule(1)',
      'select pg_terminate_backend(1)',
      'update t set a = 1',
    ]) {
      expect(queryProblem(sql), sql).not.toBeNull();
    }
    for (const sql of ["select * from t where action = 'delete'", 'select updated_at, created_at from t -- drop this later', 'with a as (select 1) select * from a;', 'select now()']) {
      expect(queryProblem(sql), sql).toBeNull();
    }
  });
});

describe('reading what code touches', () => {
  it('finds paths built the usual ways, and which are written', () => {
    const facts = readSources([
      source(
        'a.py',
        `from pathlib import Path
import os, shutil
ROOT = Path(__file__).resolve().parent
open(ROOT / 'in' / 'a.txt')
(ROOT / 'out.json').write_text('{}')
open(os.path.expanduser('~/notes/b.md'))
shutil.copy('x.csv', 'y.csv')
`,
      ),
    ]);
    const written = facts.paths.filter((p) => p.write).map((p) => p.candidates[0]);
    const opened = facts.paths.filter((p) => p.opened && !p.write).map((p) => p.candidates[0]);
    expect(written).toEqual(expect.arrayContaining([`${HOME}/job/out.json`, `${HOME}/job/y.csv`]));
    expect(opened).toEqual(expect.arrayContaining([`${HOME}/job/in/a.txt`, `${HOME}/notes/b.md`]));
  });

  it('says when it cannot tell what is written', () => {
    const facts = readSources([source('a.py', 'import time\nopen(f"log-{time.time()}.txt", "w")\n')]);
    expect(facts.unread).toEqual(['a.py line 2 writes a file whose name is worked out while it runs']);
  });

  it('reads key names, sites and programs in a script', () => {
    const facts = readSources([
      source(
        'a.mjs',
        `import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const { API_ONE } = process.env;
const two = process.env['API_TWO'];
fetch(\`https://api.example.org/v1/\${two}\`);
fetch(\`https://\${two}.example.org/\`);
execFileSync('vercel', ['metrics']);
`,
      ),
    ]);
    expect(facts.env.sort()).toEqual(['API_ONE', 'API_TWO']);
    expect(facts.hosts).toEqual(['api.example.org']);
    expect(facts.programs).toEqual(['vercel']);
  });

  it('takes a command line apart without running it', () => {
    const read = shellCommands('cd ~/job && A=1 python3 run.py --in data.csv > out.log 2>&1; ls ../other/secret.txt; cp a.json b.json | tee c.txt; echo "$(cat d.txt)"', at);
    expect(read.commands.map((c) => c.argv[0])).toEqual(['python3', 'ls', 'cp', 'tee', 'echo']);
    expect(read.reads).toEqual([`${HOME}/job/run.py`, `${HOME}/job/data.csv`, `${HOME}/job/a.json`]);
    expect(read.writes).toEqual([`${HOME}/job/out.log`, `${HOME}/job/b.json`, `${HOME}/job/c.txt`]);
    expect(read.partial).toBe(true);
  });
});

describe('reading text that is hard to read', () => {
  it('finishes on a pattern that looks like an unmatched bracket', () => {
    expect(source('a.js', 'run(a, function () {\n  if (a) /\\)/.test(a);\n}).then(done)').calls.length).toBeGreaterThan(0);
  });

  it('gives up on values built out of values without end', () => {
    const doubling = ['a0 = "x"', ...Array.from({ length: 30 }, (_, i) => `a${i + 1} = a${i} + a${i}`), 'open(a30)'];
    const long = ['a0 = "x"', ...Array.from({ length: 3000 }, (_, i) => `a${i + 1} = a${i} + "y"`), 'open(a3000)'];
    for (const lines of [doubling, long]) expect(() => readSources([source('a.py', `${lines.join('\n')}\n`)])).not.toThrow();
  });

  it('takes no key name from a shell comment, and no command from a here-document', () => {
    const read = shellCommands("# never use $MADE_UP_KEY here\ncat <<'EOF'\ncat ../private/diary.md\nEOF\nbash -c 'python3 go.py'\n", at);
    expect(read.env).toEqual([]);
    expect(read.commands.map((c) => c.argv.join(' '))).toEqual(['cat', 'python3 go.py']);
  });
});

describe('what counts as a key', () => {
  const found = (text: string) => secretContentProblem(Buffer.from(text));

  it('knows the common shapes and the values this Mac holds', () => {
    expect(found('-----BEGIN OPENSSH PRIVATE KEY-----')).toBe('a private key');
    expect(found(`t = "ghp_${'a1'.repeat(20)}"`)).toBe('a GitHub token');
    expect(found('postgres://app:sup3rsecretpw@db.example.org/app')).toBe('a password in an address');
    expect(found('api_key: "Zx81qLm04PdRt7yWc3nB"')).toBe('a password or token');
    expect(secretContentProblem(Buffer.from('the value is plainvalue42'), ['plainvalue42'])).toBe('a key stored on this Mac');
    expect(secretContentProblem(Buffer.from('ghp_', 'utf16le'), [])).toBeNull();
  });

  it('knows a value written without quotes in a settings file', () => {
    for (const [name, text] of [['a.ini', 'password = Zq7mP2vX9kLr4TnB\n'], ['a.yaml', 'api_key: 9f8a7b6c5d4e3f2a1b0c\n'], ['a.sh', 'export TOKEN=Zq7mP2vX9kLr4TnB\n']]) {
      expect(secretContentProblem(Buffer.from(text!), [], name), name).toBe('a password or token');
    }
    expect(secretContentProblem(Buffer.from('token = row.get_value2\n'), [], 'a.py')).toBeNull();
  });

  it('leaves ordinary code and data alone', () => {
    for (const text of ["token = os.environ['SUPABASE_ACCESS_TOKEN']", "const key = `${a}:${b}`", 'password: "changeme"', '{"seen":["9f8e7d6c5b4a39281706f5e4d3c2b1a0"]}', 'postgres://app:${PASSWORD}@host/db']) {
      expect(found(text), text).toBeNull();
    }
  });
});

describe('the proposing model', () => {
  it('is shown no key, and only its list is taken from its answer', () => {
    const prompt = proposalPrompt({
      prompt: 'Run it',
      folder: null,
      files: [{ path: '/a.py', why: 'Run', written: false, needed: true, text: `T = "ghp_${'a1'.repeat(20)}"` }],
      commands: ['curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123" https://example.org'],
    });
    expect(prompt).not.toContain('ghp_a1');
    expect(prompt).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    expect(parseProposal('Here:\n{"files":[{"path":"/a.py","keep":true,"why":"Run\\nit\\u202e"},{"path":1}]}')).toEqual({ files: [{ path: '/a.py', keep: true, why: 'Run it' }] });
    expect(() => parseProposal('no json')).toThrow();
  });
});
