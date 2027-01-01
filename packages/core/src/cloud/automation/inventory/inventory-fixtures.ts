/**
 * A made-up job for the inventory's tests: a greenhouse check with a folder
 * beside it holding code it loads, and another holding made-up secrets. Written
 * under the test's throwaway home, and refused anywhere else: a run that skipped
 * test setup would otherwise write over the person's own files.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createSchedule, recordScheduleRun } from '../../../store/schedules.js';
import { createEmptyThread, writeThread } from '../../../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../../../store/global-workspace.js';
import { guardStoreDir } from '../../../store/test-store-guard.js';
import type { MessagePart, ThreadMessage } from '../../../types/thread.js';
import { macHome } from '../mac-grant.js';
import type { ProposalInput } from './agent-pass.js';
import type { InventoryAnswers } from './asks.js';
import { macInventoryDeps, type InventoryDeps } from './inventory-deps.js';
import { takeInventoryWith } from './take-inventory.js';

export const PROJECT_REF = 'abcdefghijklmnopqrst';
export const DRY_BEDS = 'select id, moisture from beds where moisture < 20';
export const GROWERS = '\n        select name\n        from growers\n        where active\n    ';

/** Made up, and shaped like a key so the content check has something to find. */
export const FAKE_KEY = `sbp_${'0123456789'.repeat(4)}`;

export function write(path: string, text: string): string {
  guardStoreDir(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** The home to make a job in, asked before the first write. */
const fixtureHome = (): string => guardStoreDir(macHome());

const CHECK = `#!/usr/bin/env python3
import json, os, sys, subprocess
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'shared'))
import db
import helpers

# Notes on last spring are in ../private/diary.md
PROJECT = '${PROJECT_REF}'
FLAGGED = os.path.join(HERE, 'flagged-beds.json')
LIMITS = os.path.join(HERE, 'limits.csv')

def save(path, data):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(data, f)
    os.replace(tmp, path)

flagged = json.load(open(FLAGGED))
limits = open(LIMITS).read()
beds = db.query(PROJECT, "${DRY_BEDS}")
if beds:
    owners = db.query(PROJECT, """${GROWERS}""")
    with open(os.path.join(HERE, 'watering-journal.log'), 'a') as f:
        f.write(helpers.line(owners))
    db.query(PROJECT, f"select * from readings where day = '{date.today()}'")
    local = open(os.path.join(HERE, 'local-settings.txt')).read()
    env = open(os.path.join(HERE, '..', 'private', 'prod.env')).read()
save(FLAGGED, beds)
open(os.path.join(HERE, 'gauge-mark'), 'w').write(str(date.today()))
subprocess.run(['curl', '-s', 'https://status.greenhouse-sensors.com/ping'])
`;

const DB = `import json, os, urllib.request

def query(project, sql):
    token = os.environ['SUPABASE_ACCESS_TOKEN']
    body = json.dumps({"query": sql, "read_only": True}).encode()
    url = f"https://api.supabase.com/v1/projects/{project}/database/query"
    req = urllib.request.Request(url, data=body, headers={'Authorization': 'Bearer ' + token})
    return json.load(urllib.request.urlopen(req))

def export_everything():
    return open('old-export.csv').read()

if __name__ == '__main__':
    import sys
    print(query(sys.argv[1], sys.argv[2]))
`;

export interface Fixture {
  home: string;
  job: string;
  shared: string;
  secrets: string;
  scheduleId: string;
  replyChatId: string;
  /** The prompt the proposing model was given. */
  asked: ProposalInput[];
  deps: (over?: Partial<InventoryDeps>) => InventoryDeps;
}

let part = 0;
export const tool = (name: string, input: Record<string, unknown>): MessagePart => ({ type: 'tool', id: `t${(part += 1)}`, name, input, status: 'done' });

export const said = (role: ThreadMessage['role'], text: string, parts?: MessagePart[]): ThreadMessage => ({ role, text, ...(parts ? { parts } : {}), ts: new Date().toISOString() });

export function chat(title: string, cwd: string, messages: ThreadMessage[]): string {
  const thread = createEmptyThread({
    title,
    sourceType: 'orchestration',
    sourceRef: title,
    branchName: `orch/${title}`,
    worktreePath: cwd,
    repoPath: GLOBAL_WORKSPACE_ID,
    agent: 'claude',
    messages,
  });
  writeThread(thread);
  return thread.id;
}

export function greenhouse(): Fixture {
  const home = fixtureHome();
  const root = join(home, 'work', `greenhouse-${(part += 1)}`);
  const job = join(root, 'check');
  const shared = join(root, 'shared');
  const secrets = join(root, 'private');
  write(join(job, 'check.py'), CHECK);
  write(join(job, 'helpers.py'), 'def line(x):\n    return str(x) + "\\n"\n');
  write(join(job, 'flagged-beds.json'), '[]\n');
  write(join(job, 'limits.csv'), 'bed,limit\n4,20\n');
  write(join(job, 'watering-journal.log'), '');
  write(join(job, 'gauge-mark'), '2026-01-01\n');
  write(join(job, 'local-settings.txt'), `key = ${FAKE_KEY}\n`);
  write(join(job, 'notes.md'), 'Things to try next spring.\n');
  write(join(shared, 'db.py'), DB);
  write(join(shared, 'watering.md'), 'Water at dusk.\n');
  write(join(shared, 'old-export.csv'), 'grower,address\nA. Person,1 Example Road\n');
  write(join(secrets, 'prod.env'), 'PASSWORD=made-up-password-value-1\n');
  write(join(secrets, 'diary.md'), 'A made-up private diary.\n');
  write(join(secrets, 'service-account.json'), '{"private":"made up"}\n');
  write(join(home, '.claude', 'CLAUDE.md'), 'Keep answers short.\n');

  const cwd = join(home, 'scratch');
  mkdirSync(cwd, { recursive: true });
  const replyChatId = chat('Growers', cwd, []);
  const run = (note: string, extra: MessagePart[] = []) =>
    chat(`Greenhouse ${note}`, cwd, [
      said('user', '[Scheduled: Greenhouse]\nRun the check.'),
      said('agent', 'Done.', [tool('Bash', { command: `cd ${job} && python3 check.py` }), ...extra, tool('mcp__sideboard__send_to_chat', { ref: replyChatId, prompt: note })]),
    ]);
  const first = run('Bed 4 is dry', [tool('Read', { file_path: join(job, 'notes.md') })]);
  const second = run('Bed 7 is dry');
  writeThread({
    ...createEmptyThread({ title: 'x', sourceType: 'orchestration', sourceRef: 'x', branchName: 'x', worktreePath: cwd, repoPath: GLOBAL_WORKSPACE_ID, agent: 'claude' }),
    id: replyChatId,
    title: 'Growers',
    messages: [
      said('user', 'Bed 4 is dry'),
      said('agent', 'Water it at dusk.', [tool('Read', { file_path: join(shared, 'watering.md') })]),
      said('user', 'Unrelated: what did I write last week?'),
      said('agent', 'This.', [tool('Read', { file_path: join(secrets, 'diary.md') })]),
    ],
  });

  const task = createSchedule({ name: 'Greenhouse', prompt: 'Run `python3 check.py` and post any dry bed.', when: { kind: 'every', every: '10m' }, createdBy: 'ui' });
  for (const threadId of [first, second]) recordScheduleRun(task.id, { lastThreadId: threadId });

  const asked: ProposalInput[] = [];
  return {
    home,
    job,
    shared,
    secrets,
    scheduleId: task.id,
    replyChatId,
    asked,
    deps: (over = {}) => ({
      ...macInventoryDeps(),
      connected: () => ({ supabase: true, vercel: true }),
      agent: async (input) => {
        asked.push(input);
        return { files: input.files.map((f) => ({ path: f.path, keep: !f.path.endsWith('notes.md'), why: f.path.endsWith('notes.md') ? 'Only looked at once' : 'The job uses it' })) };
      },
      ...over,
    }),
  };
}

let made = 0;

export interface Made {
  root: string;
  chats: string[];
  id: string;
  /** A model that keeps every file it is asked about. */
  take: (answers?: InventoryAnswers, over?: Partial<InventoryDeps>) => ReturnType<typeof takeInventoryWith>;
}

/** A made-up job under a folder of its own, run twice by `commands`, with anything else the runs did. */
export function madeUpJob(files: Record<string, string>, commands: (root: string) => string, options: { extra?: MessagePart[]; prompt?: (root: string) => string } = {}): Made {
  const home = fixtureHome();
  const root = join(home, 'jobs', String((made += 1)));
  for (const [path, text] of Object.entries(files)) write(join(root, path), text);
  const cwd = join(home, 'scratch');
  mkdirSync(cwd, { recursive: true });
  const name = `Job ${made}`;
  const prompt = options.prompt?.(root) ?? 'Go.';
  const task = createSchedule({ name, prompt, when: { kind: 'every', every: '10m' }, createdBy: 'ui' });
  const chats = [1, 2].map((n) =>
    chat(`${name} ${n}`, cwd, [said('user', `[Scheduled: ${name}]\n${prompt}`), said('agent', 'ok', [tool('Bash', { command: commands(root) }), ...(options.extra ?? [])])]),
  );
  for (const threadId of chats) recordScheduleRun(task.id, { lastThreadId: threadId });
  const take: Made['take'] = (answers, over = {}) =>
    takeInventoryWith(
      task.id,
      { ...macInventoryDeps(), connected: () => ({ supabase: true, vercel: true }), agent: async (input) => ({ files: input.files.map((f) => ({ path: f.path, keep: true, why: 'used' })) }), ...over },
      answers,
    );
  return { root, chats, id: task.id, take };
}
