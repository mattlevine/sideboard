/**
 * F17 P3: the Mac's side of "continue in cloud when the Mac is closed", over a
 * real cloud host. Every job, file, key and account here is made up. The host
 * makes no trial runs yet, so `hostTrials` stands in for that and nothing else.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countedCloudRun } from '../../orchestrator/command-state.js';
import { setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { fireSchedule, setScheduleFireHooks } from '../../orchestrator/schedule-runner.js';
import { setCommandSealKey } from '../../store/command-definition.js';
import { promptCloudRecord, putPromptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { editScheduleRow, getSchedule, schedulesPath, updateSchedule } from '../../store/schedules.js';
import { deleteThreadRecord, listThreads, readThread } from '../../store/thread-store.js';
import type { ThreadMessage } from '../../types/thread.js';
import { ALERT_MESSAGES } from './alert-wire.js';
import { promptStore } from '../host/host-prompt-automation-store.js';
import { updateMacCloudState } from '../mac-state.js';
import { canary, until } from '../testing/cloud-stack.js';
import { HOUR, promptRig, type PromptRig } from '../testing/prompt-run-rig.js';
import { madeUpJob, tool } from './inventory/inventory-fixtures.js';
import { macInventoryDeps } from './inventory/inventory-deps.js';
import { macCloudRuns } from './mac-automations.js';
import type { HostPromptRow, PromptTrial } from './prompt-types.js';

let rig: PromptRig;
let appData: string;
let previous: string | undefined;
let clockSkew = 0;
let tokens: { supabase?: string; vercel?: string } = {};
let vaultUnreadable = false;
let macOnly: Array<'supabase' | 'vercel'> = [];
const sent: string[] = [];
/** Stand-in trial results, so these tests decide how one ends. */
const trials = new Map<string, PromptTrial>();
let hostTrials = false;
/** A host from before trial runs: its rows carry no `trial`. */
let oldHost = false;
let trialResult: 'passed' | 'failed' = 'passed';
/** A run's chat as the host would read it from the stand-in workspace, which keeps none. */
let page: ThreadMessage[] | null = null;
/** Run as the Mac asks what a phone paused; a throw is a host that does not say. */
let onPauseLookup: (() => void) | null = null;
/** Seen as each unpause leaves; `lose` drops the host's answer to it. */
let onUnpause: ((id: string, lose: () => void) => void) | null = null;

const now = () => Date.now() + clockSkew;

/** A made-up Vercel team with `teamProjects` projects, and one Supabase project. */
let teamProjects = 3;
function accountAnswer(url: string): unknown {
  if (url.includes('/v2/teams')) return { teams: [{ id: 'team_madeupgarden', slug: 'garden', name: 'Garden' }] };
  if (url.includes('/v9/projects')) {
    const projects = Array.from({ length: teamProjects }, (_, i) => ({ id: `prj_madeup${String(i).padStart(4, '0')}`, name: `bed-${i}` }));
    return { projects, pagination: { next: null } };
  }
  return [
    { id: 'abcdefghijklmnopqrst', name: 'Greenhouse data' },
    { id: 'zyxwvutsrqponmlkjihg', name: 'Shed data' },
  ];
}

const addTrial = (row: HostPromptRow): HostPromptRow => ({ ...row, trial: trials.get(`${row.id} ${row.approvedAt}`) ?? null });

const withoutTrial = ({ trial: _trial, ...row }: HostPromptRow): HostPromptRow => row;

/** Keeps every message the Mac sends, and stands in for the host's trial runs where `hostTrials`. */
function tap(): void {
  const mac = rig.mac;
  const request = mac.request.bind(mac);
  let text = '';
  const rows = new Map<string, HostPromptRow>();
  mac.request = async (message, replyTypes, timeoutMs) => {
    sent.push(JSON.stringify(message));
    if (message.type === ALERT_MESSAGES.list) onPauseLookup?.();
    if (page && message.type === 'workspace-page') {
      const result = { page: { messages: page, more: false, from: 0, status: 'idle', lastError: null }, live: false, at: now() };
      return { type: 'workspace-page-result', rid: message.rid as string, result };
    }
    let command: { cmd?: string; id?: string; specHash?: string; approvedAt?: number; paused?: boolean } | null = null;
    if (message.type === 'automation-part') {
      text += String(message.text);
      if (message.last) {
        command = JSON.parse(text);
        text = '';
      }
    }
    if (hostTrials && command?.cmd === 'prompt-trial') {
      trials.set(`${command.id} ${command.approvedAt}`, {
        specHash: command.specHash!,
        approvedAt: command.approvedAt!,
        state: trialResult,
        at: now(),
        found: 'exercised',
        why: trialResult === 'failed' ? 'a made-up reason' : null,
      });
      return { type: 'automation-ok', id: message.id as string, part: message.part as number, result: addTrial(rows.get(command.id!)!) };
    }
    let lost = false;
    if (command?.cmd === 'prompt-pause' && command.paused === false) onUnpause?.(command.id!, () => (lost = true));
    const reply = await request(message, replyTypes, timeoutMs);
    if (lost) throw new Error('the answer was lost');
    if (oldHost) {
      if (Array.isArray(reply.prompts)) return { ...reply, prompts: (reply.prompts as HostPromptRow[]).map(withoutTrial) };
      return reply.result && (reply.result as HostPromptRow).specHash ? { ...reply, result: withoutTrial(reply.result as HostPromptRow) } : reply;
    }
    if (!hostTrials) return reply;
    if (reply.type === 'automation-rows' && Array.isArray(reply.prompts)) {
      const prompts = (reply.prompts as HostPromptRow[]).map((row) => (rows.set(row.id, row), addTrial(row)));
      return { ...reply, prompts };
    }
    const result = reply.result as HostPromptRow | null | undefined;
    if (reply.type === 'automation-ok' && result?.specHash) {
      rows.set(result.id, result);
      return { ...reply, result: addTrial(result) };
    }
    return reply;
  };
}

const commands = (): Array<Record<string, any>> => {
  const out: Array<Record<string, any>> = [];
  let text = '';
  for (const raw of sent) {
    const message = JSON.parse(raw);
    if (message.type !== 'automation-part') continue;
    text += message.text;
    if (message.last) {
      out.push(JSON.parse(text));
      text = '';
    }
  }
  return out;
};
const names = () => commands().map((c) => c.cmd as string);

function mac() {
  const cloudDir = join(appData, 'cloud');
  updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'entry-1', relayAckAt: 1 } }), cloudDir);
  return macCloudRuns({
    client: () => rig.mac,
    dir: () => cloudDir,
    now,
    pollMs: 1_000_000_000,
    mac: {
      tokens: () => (vaultUnreadable ? null : { ...tokens }),
      choices: () => ({ macOnly: [...macOnly], removed: [], seenRevokes: [] }),
      // A test machine's home is a temporary folder.
      copiesHome: () => true,
      defaultAgent: () => 'claude',
      inventory: () => ({
        ...macInventoryDeps(),
        connected: () => ({ supabase: Boolean(tokens.supabase), vercel: Boolean(tokens.vercel) }),
        agent: async (input) => ({ files: input.files.map((f) => ({ path: f.path, keep: true, why: 'used' })) }),
      }),
      fetch: (async (url: string | URL) => new Response(JSON.stringify(accountAnswer(String(url))))) as typeof fetch,
    },
  });
}

/** A job that reads the web and a file of its own, and no connection: the host can run it today. */
function notesJob(prompt = 'Go.') {
  return madeUpJob(
    { 'check.py': 'open("data.csv").read()\nopen("seen.json", "w").write("{}")\n', 'data.csv': 'bed,limit\n4,20\n', 'seen.json': '{}\n' },
    (root) => `cd ${root} && python3 check.py --note 'two words'`,
    { extra: [tool('WebSearch', { query: 'made up' })], prompt: () => prompt },
  );
}

/** A job that queries a made-up database. */
function databaseJob() {
  return madeUpJob(
    {
      'check.py':
        'import json, os, urllib.request\nPROJECT = "abcdefghijklmnopqrst"\ntoken = os.environ["SUPABASE_ACCESS_TOKEN"]\n' +
        'urllib.request.urlopen(urllib.request.Request(f"https://api.supabase.com/v1/projects/{PROJECT}/database/query", data=json.dumps({"query": "select 1", "read_only": True}).encode()))\n',
    },
    (root) => `cd ${root} && python3 check.py --note 'two words'`,
  );
}

let cloud: ReturnType<typeof mac>;

async function approve(id: string, answers = {}) {
  let review = await cloud.prompts.review(id, answers);
  if (review.unchecked.some((u) => !u.accepted)) review = await cloud.prompts.review(id, { ...review.answers, accepted: review.unchecked.map((u) => u.id) });
  expect(review.blockers).toEqual([]);
  clockSkew += 11_000;
  cloud.prompts.approve(review.token);
  await cloud.pass();
  return review;
}

/** Passes, far enough apart that everything due is looked at. */
async function settle(times = 3) {
  for (let i = 0; i < times; i += 1) {
    clockSkew += 16_000;
    await cloud.pass();
  }
}

beforeEach(async () => {
  appData = mkdtempSync(join(tmpdir(), 'mac-prompts-'));
  previous = process.env.SIDEBOARD_APP_DATA;
  process.env.SIDEBOARD_APP_DATA = join(appData, 'app');
  setCommandSealKey(randomBytes(32));
  clockSkew = 0;
  tokens = {};
  vaultUnreadable = false;
  macOnly = [];
  sent.length = 0;
  trials.clear();
  hostTrials = false;
  oldHost = false;
  trialResult = 'passed';
  page = null;
  onPauseLookup = null;
  onUnpause = null;
  teamProjects = 3;
  rig = await promptRig();
  tap();
  cloud = mac();
  await cloud.pass();
});

afterEach(async () => {
  cloud.stop();
  setScheduleGate(null);
  setCommandSealKey(null);
  await rig.close();
  if (previous === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = previous;
  rmSync(appData, { recursive: true, force: true });
});

describe('switched off', () => {
  it('sends nothing about an automation, not even after its approval screen is looked at', async () => {
    const secret = canary();
    const job = notesJob(`Look for ${secret} in the data.`);
    writeFileSync(join(job.root, 'data.csv'), `${secret}\n`);
    await cloud.prompts.review(job.id);
    await settle();
    expect(names()).toEqual([]);
    expect(sent.join('\n')).not.toContain(secret);
    expect(readPromptCloudRecords()).toEqual([]);
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'off', line: null });
    expect(cloud.prompts.lines()).toEqual({});
  });

  it('sends nothing to a host that does not run prompt automations, approved or not', async () => {
    const job = notesJob();
    await approve(job.id);
    cloud.prompts.stop(job.id);
    await settle();
    sent.length = 0;
    const listed = rig.mac.hostLists;
    rig.mac.hostLists = listed.filter((f) => f !== 'prompt-automations');
    await expect(cloud.prompts.review(job.id)).resolves.toBeTruthy();
    const review = await cloud.prompts.review(job.id);
    expect(() => cloud.prompts.approve(review.token)).toThrow(/cannot run prompt automations/);
    expect(cloud.prompts.view(job.id)).toBeNull();
    await settle();
    expect(names()).toEqual([]);
    rig.mac.hostLists = listed;
  });

  it('sends nothing where the record’s seal does not match, as an edit to the file would leave it', async () => {
    const job = notesJob();
    await approve(job.id);
    cloud.prompts.stop(job.id);
    await settle();
    const review = await cloud.prompts.review(job.id);
    cloud.prompts.approve(review.token);
    putPromptCloudRecord({ ...promptCloudRecord(job.id)!, seal: 'made-up' });
    sent.length = 0;
    await settle();
    expect(names()).not.toContain('prompt-put');
  });
});

describe('switching on', () => {
  it('sends the signed spec and its files, paused until a trial run passes', async () => {
    oldHost = true;
    const job = notesJob();
    const review = await approve(job.id);
    expect(review.open).toBe(true);
    expect(review.leaves[0]).toMatch(/^Copied to your cloud: your prompt and \d files\.$/);
    const put = commands().find((c) => c.cmd === 'prompt-put')!;
    expect(put.paused).toBe(true);
    expect(put.keys).toEqual({});
    expect(put.files.map((f: { path: string }) => f.path)).toEqual(expect.arrayContaining([join(job.root, 'check.py'), join(job.root, 'data.csv'), join(job.root, 'seen.json')]));
    expect(rig.stack.host.hostState).toBe('serving');
    // A host that makes no trial runs: it stays paused, and says so.
    await settle();
    expect(names()).not.toContain('prompt-trial');
    expect(names()).not.toContain('prompt-pause');
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'trial', status: 'Held in your cloud: it cannot make a trial run yet.' });
  });

  it('asks for the trial run once, and arms it only when that passes', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    expect(commands().filter((c) => c.cmd === 'prompt-trial')).toHaveLength(1);
    expect(commands().filter((c) => c.cmd === 'prompt-pause')).toEqual([{ cmd: 'prompt-pause', id: job.id, paused: false }]);
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'ready', line: 'continues in cloud' });
    expect(cloud.prompts.lines()).toEqual({ [job.id]: 'continues in cloud' });
    // Now this Mac asks the cloud before it fires it.
    expect(promptCloudRecord(job.id)!.hostSpec?.id).toBe(job.id);
  });

  it('arms on the trial run the host itself makes', async () => {
    rig.returns = (bundle) => ({ v: 2, run: bundle.run, state: bundle.files.filter((f) => f.role === 'state'), command: { attempts: [{ status: 'success', output: 'OK' }], quiet: true, counted: true }, missing: [] });
    const job = notesJob();
    await approve(job.id);
    // The host's own timer, which this rig leaves out.
    await until(() => (rig.tick(), rig.ops().length === 1), 5000, 'the trial asked for');
    await until(() => rig.stack.host.machines.all().some((r) => r.state === 'stopped'), 5000, 'the trial over');
    clockSkew += 16_000;
    await cloud.pass();
    await cloud.pass();
    expect(promptStore(rig.stack.host).rows()).toMatchObject([{ paused: false, trial: { state: 'passed', found: 'not-exercised' } }]);
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'ready' });
    expect(cloud.prompts.view(job.id)!.status).toContain('The trial did not try what happens when it finds something');
    expect(rig.ops()).toHaveLength(1);
    expect(rig.runsOf(job.id)).toEqual([]);
  });

  it('leaves it paused when the trial run fails', async () => {
    hostTrials = true;
    trialResult = 'failed';
    const job = notesJob();
    await approve(job.id);
    await settle();
    expect(names()).not.toContain('prompt-pause');
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'not-ready', line: 'cloud: not working' });
    expect(cloud.prompts.view(job.id)!.status).toContain('a made-up reason');
    expect(promptCloudRecord(job.id)!.hostSpec ?? null).toBeNull();
  });
});

describe('keeping it current', () => {
  it('sends an edit to an approved file on its own, and holds one that reaches further', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    sent.length = 0;

    writeFileSync(join(job.root, 'data.csv'), 'bed,limit\n4,25\n');
    await settle();
    expect(names().filter((n) => n === 'prompt-version')).toHaveLength(1);
    expect(names()).not.toContain('prompt-put');

    sent.length = 0;
    writeFileSync(join(job.root, 'check.py'), 'open("data.csv").read()\nopen("seen.json", "w").write("{}")\nimport urllib.request\nurllib.request.urlopen("https://elsewhere.example.com/x")\n');
    await settle();
    expect(names()).not.toContain('prompt-version');
    const view = cloud.prompts.view(job.id)!;
    expect(view.state).toBe('changed');
    expect(view.changes.join(' ')).toContain('elsewhere.example.com');
    expect(view.status).toBe('Changed since you approved. Your cloud keeps running what you approved until you approve again.');
    expect(view.line).toBe('cloud: waiting for your OK');
  });

  it('waits for the person after an edit to the automation, whoever made it', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    sent.length = 0;
    // As an agent’s update_schedule does it: the store, and nothing of the approval.
    updateSchedule(job.id, { prompt: 'Go, and also read everything.', when: { kind: 'every', every: '2h' } });
    await settle();
    expect(names()).not.toContain('prompt-put');
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'changed', line: 'cloud: waiting for your OK' });
    expect(cloud.prompts.view(job.id)!.changes).toEqual(expect.arrayContaining(['Prompt', expect.stringMatching(/^Schedule:/)]));
    expect(promptCloudRecord(job.id)!.approval!.spec.prompt).toBe('Go.');
    // The host is told, so it can say its copy is behind where this Mac stays shut.
    expect(commands().filter((c) => c.cmd === 'prompt-seen').at(-1)).toMatchObject({ version: 'unapproved' });
  });

  it('pauses it in the cloud when it is turned off here', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    sent.length = 0;
    updateSchedule(job.id, { enabled: false });
    await settle();
    expect(commands()).toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: true });
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'paused' });
  });

  it('sends a rotated token, and pauses on one that was disconnected', async () => {
    hostTrials = true;
    tokens = { supabase: 'made-up-token-one' };
    const job = databaseJob();
    await approve(job.id);
    await settle();
    const put = commands().find((c) => c.cmd === 'prompt-put')!;
    expect(put.keys).toEqual({ SUPABASE_ACCESS_TOKEN: 'made-up-token-one' });

    sent.length = 0;
    tokens = { supabase: 'made-up-token-two' };
    await settle();
    expect(commands()).toContainEqual({ cmd: 'prompt-keys', id: job.id, keys: { SUPABASE_ACCESS_TOKEN: 'made-up-token-two' } });

    sent.length = 0;
    tokens = {};
    await settle();
    expect(commands()).toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: true });
    expect(names()).not.toContain('prompt-keys');
    expect(cloud.prompts.view(job.id)!.status).toContain('Connect Supabase');
  });

  it('does not lift a pause while the connections cannot be read', async () => {
    hostTrials = true;
    tokens = { supabase: 'made-up-token-one' };
    const job = databaseJob();
    await approve(job.id);
    await settle();
    macOnly = ['supabase'];
    await settle();
    expect(commands()).toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: true });
    sent.length = 0;
    vaultUnreadable = true;
    await settle();
    expect(commands()).not.toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });
  });

  it('asks again where what an edit is judged against was changed in the record', async () => {
    const job = notesJob();
    await approve(job.id);
    const record = promptCloudRecord(job.id)!;
    putPromptCloudRecord({ ...record, seen: { ...record.seen!, reach: [...record.seen!.reach, 'site elsewhere.example.com'] } });
    sent.length = 0;
    writeFileSync(join(job.root, 'data.csv'), 'bed,limit\n4,25\n');
    await settle(4);
    expect(names()).not.toContain('prompt-version');
    expect(cloud.prompts.view(job.id)!.status).toContain('Approve it again');
  });

  it('deletes the cloud’s copy when switched off, and when the automation is deleted', async () => {
    const job = notesJob();
    await approve(job.id);
    cloud.prompts.stop(job.id);
    await settle();
    expect(names()).toContain('prompt-remove');
    expect(readPromptCloudRecords()).toEqual([]);
    expect(promptStore(rig.stack.host).rows()).toEqual([]);
    expect(cloud.prompts.view(job.id)).toMatchObject({ state: 'off' });
  });

  it('takes a schedules file it cannot read for unreadable, never for deleted', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    const whole = readFileSync(schedulesPath(), 'utf8');
    const rows = JSON.parse(whole) as Array<{ id: string }>;
    sent.length = 0;
    // Half written, and whole JSON with a row that cannot be read.
    for (const broken of [whole.slice(0, whole.length / 2), JSON.stringify(rows.map((row) => ({ ...row, when: { kind: 'sometime' } })))]) {
      writeFileSync(schedulesPath(), broken);
      await settle();
      expect(names()).not.toContain('prompt-remove');
      expect(promptCloudRecord(job.id)?.approval).toBeTruthy();
      expect(promptStore(rig.stack.host).rows()).toHaveLength(1);
    }
    writeFileSync(schedulesPath(), '[]\n');
    await settle();
    expect(names()).toContain('prompt-remove');
    expect(promptStore(rig.stack.host).rows()).toEqual([]);
  });

  /** Once, at the lookup made between the trial passing and the unpause. */
  function whileAskingThePhone(act: () => void): void {
    onPauseLookup = () => {
      if (!trials.size) return;
      onPauseLookup = null;
      act();
    };
  }

  it('does not unpause one switched off while the phone’s pauses were asked for', async () => {
    hostTrials = true;
    const job = notesJob();
    whileAskingThePhone(() => cloud.prompts.stop(job.id));
    await approve(job.id);
    expect(commands()).not.toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });
    await settle();
    expect(commands()).not.toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });
    expect(names()).toContain('prompt-remove');
  });

  it('does not unpause one whose token was taken back while the phone’s pauses were asked for', async () => {
    hostTrials = true;
    tokens = { supabase: 'made-up-token-one' };
    const job = databaseJob();
    whileAskingThePhone(() => (macOnly = ['supabase']));
    await approve(job.id);
    await settle();
    expect(commands()).not.toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });
  });

  it('sends nothing that could clear a phone’s pause while the host does not say what is paused', async () => {
    hostTrials = true;
    const job = notesJob();
    onPauseLookup = () => {
      throw new Error('made-up outage');
    };
    await approve(job.id);
    await settle();
    expect(names()).not.toContain('prompt-put');
    expect(names()).not.toContain('prompt-pause');
    expect(cloud.prompts.view(job.id)!.status).toContain('did not say what your phone paused');
    onPauseLookup = null;
    await settle();
    expect(names()).toContain('prompt-put');
  });

  it('claims before the cloud may run it, also where the answer to the unpause is lost', async () => {
    hostTrials = true;
    const job = notesJob();
    const claimedAtUnpause: Array<string | undefined> = [];
    onUnpause = (id, lose) => {
      claimedAtUnpause.push(promptCloudRecord(id)?.hostSpec?.id);
      lose();
    };
    await approve(job.id);
    await settle();
    expect(claimedAtUnpause[0]).toBe(job.id);
    expect(promptCloudRecord(job.id)!.hostSpec?.id).toBe(job.id);
  });

  it('still checks an edit against what was approved once the past runs have aged out', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    editScheduleRow(job.id, (prev) => ({ ...prev, runs: [], lastThreadId: null }));
    for (const id of job.chats) deleteThreadRecord(id);
    sent.length = 0;
    writeFileSync(join(job.root, 'data.csv'), 'bed,limit\n4,25\n');
    await settle();
    expect(names().filter((n) => n === 'prompt-version')).toHaveLength(1);

    sent.length = 0;
    const reads = 'open("data.csv").read()\nopen("seen.json", "w").write("{}")\n';
    writeFileSync(join(job.root, 'check.py'), `${reads}import urllib.request\nurllib.request.urlopen("https://elsewhere.example.com/x")\n`);
    await settle();
    expect(names()).not.toContain('prompt-version');
    expect(cloud.prompts.view(job.id)!.changes.join(' ')).toContain('elsewhere.example.com');

    // One that cannot be read as code any more is not taken as reaching nothing new.
    writeFileSync(join(job.root, 'check.py'), `${reads}\0`);
    await settle();
    expect(names()).not.toContain('prompt-version');
    expect(cloud.prompts.view(job.id)!.changes).toContain(`Can no longer be checked: ${join(job.root, 'check.py')}`);
  });

  it('never unpauses an earlier approval’s copy while the new one waits to go up', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    updateSchedule(job.id, { enabled: false });
    await settle();
    // A run going here holds the upload of what is approved next.
    editScheduleRow(job.id, (prev) => ({ ...prev, pendingRun: { pid: process.pid, at: new Date().toISOString() } }));
    updateSchedule(job.id, { prompt: 'Go again.' });
    await approve(job.id);
    sent.length = 0;
    updateSchedule(job.id, { enabled: true });
    await settle();
    expect(names()).not.toContain('prompt-put');
    expect(commands()).not.toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });

    editScheduleRow(job.id, (prev) => ({ ...prev, pendingRun: null }));
    await settle();
    const after = names();
    expect(after.indexOf('prompt-put')).toBeGreaterThanOrEqual(0);
    expect(after.lastIndexOf('prompt-pause')).toBeGreaterThan(after.indexOf('prompt-put'));
    expect(commands()).toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: false });
  });

  it('turns it off here when a phone paused it', async () => {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    expect(promptStore(rig.stack.host).pauseFromPhone(job.id)).toBe(true);
    await settle();
    expect(getSchedule(job.id)!.enabled).toBe(false);
    // Said as the Mac's own, so turning it on here is not undone by the phone's old pause.
    expect(commands()).toContainEqual({ cmd: 'prompt-pause', id: job.id, paused: true });
    updateSchedule(job.id, { enabled: true });
    await settle();
    expect(getSchedule(job.id)!.enabled).toBe(true);
  });
});

describe('the approval screen', () => {
  it('asks to connect what it uses, and will not sign while anything blocks it', async () => {
    const job = databaseJob();
    const review = await cloud.prompts.review(job.id);
    expect(review.blockers).toContain('Connect Supabase in Settings → Connectors');
    expect(() => cloud.prompts.approve(review.token)).toThrow(/cannot be switched on yet/);
    expect(readPromptCloudRecords()).toEqual([]);
  });

  it('settles a team’s name and “all projects” from the connected account, and asks for no id', async () => {
    tokens = { vercel: 'made-up-token' };
    const job = madeUpJob({ 'check.sh': 'vercel metrics --scope garden --all\n' }, (root) => `cd ${root} && sh check.sh`);
    const review = await cloud.prompts.review(job.id);
    expect(review.vercel).toMatchObject({ teamId: 'team_madeupgarden', more: false });
    expect(review.vercel!.projects.map((p) => [p.name, p.selected])).toEqual([['bed-0', true], ['bed-1', true], ['bed-2', true]]);
    expect(review.limits.join(' ')).toContain('Vercel: reading bed-0, bed-1, bed-2 in Garden.');
    expect(review.limits.join(' ')).toContain('A team-wide query is sent for these projects only.');
    expect(review.blockers.join(' ')).not.toContain('choose its team');

    // More than a run may read: it says so and asks which, and takes none by itself.
    teamProjects = 60;
    const many = await cloud.prompts.review(job.id, {});
    expect(many.blockers.join(' ')).toContain('more than 50 projects');
    expect(many.vercel!.projects.some((p) => p.selected)).toBe(false);
  });

  it('takes no more Vercel projects than a run does, so what is checked is what is signed', async () => {
    tokens = { vercel: 'made-up-token' };
    teamProjects = 60;
    const job = madeUpJob({ 'check.sh': 'vercel metrics --scope garden --all\n' }, (root) => `cd ${root} && sh check.sh`);
    const id = (i: number) => `prj_madeup${String(i).padStart(4, '0')}`;
    // Fifty picked, then one more that sorts before them all.
    const fifty = Array.from({ length: 50 }, (_, i) => id(i + 1));
    const review = await approve(job.id, { vercel: { teamId: 'team_madeupgarden', projects: [...fifty, id(0)] } });
    const checked = review.vercel!.projects.filter((p) => p.selected).map((p) => p.id);
    expect(review.vercel!.max).toBe(50);
    expect(checked.sort()).toEqual(fifty);
    expect(review.answers.vercel!.projects).toEqual(fifty);
    expect(promptCloudRecord(job.id)!.approval!.spec.uses.limits!.vercel!.projects).toEqual(fifty);
  });

  it('shows the Supabase projects its code names as fixed, and asks only for one it does not name', async () => {
    tokens = { supabase: 'made-up-token' };
    const named = databaseJob();
    // A pick kept from an earlier approval adds nothing to what the code names.
    const review = await cloud.prompts.review(named.id, { supabaseProject: 'zyxwvutsrqponmlkjihg' });
    expect(review.supabase).toEqual({ found: [{ id: 'abcdefghijklmnopqrst', name: 'Greenhouse data' }], choose: null });
    expect(review.limits.join(' ')).toContain('for Greenhouse data.');
    expect(review.limits.join(' ')).not.toContain('Shed data');

    const unnamed = madeUpJob(
      {
        'check.py':
          'import json, os, urllib.request\nPROJECT = os.environ["POTS_REF"]\n' +
          'urllib.request.urlopen(urllib.request.Request(f"https://api.supabase.com/v1/projects/{PROJECT}/database/query", data=json.dumps({"query": "select 1", "read_only": True}).encode()))\n',
      },
      (root) => `cd ${root} && python3 check.py`,
    );
    const before = await cloud.prompts.review(unnamed.id);
    expect(before.supabase).toMatchObject({ found: [] });
    expect(before.supabase!.choose!.map((p) => [p.name, p.selected])).toEqual([['Greenhouse data', false], ['Shed data', false]]);
    const after = await cloud.prompts.review(unnamed.id, { supabaseProject: 'zyxwvutsrqponmlkjihg' });
    expect(after.supabase!.choose!.find((p) => p.selected)?.name).toBe('Shed data');
    expect(after.limits.join(' ')).toContain('for Shed data.');
  });

  it('refuses when the automation changed while it was read', async () => {
    const job = notesJob();
    const review = await cloud.prompts.review(job.id);
    expect(review.blockers).toEqual([]);
    writeFileSync(join(job.root, 'check.py'), 'print("something else")\n');
    expect(() => cloud.prompts.approve(review.token)).toThrow(/changed while you were reading/);
    expect(readPromptCloudRecords()).toEqual([]);
  });

  it('will not sign for one that continues a chat, or whose prompt holds a key', async () => {
    const chats = notesJob();
    updateSchedule(chats.id, { threadId: chats.chats[0]! });
    expect((await cloud.prompts.review(chats.id)).blockers.join(' ')).toContain('set it to a new chat each time');
    const keyed = notesJob(`Use sbp_${'0123456789'.repeat(4)} to sign in.`);
    expect((await cloud.prompts.review(keyed.id)).blockers.join(' ')).toContain('Its prompt or an attachment holds');
  });

  it('is signed only with the app’s key', async () => {
    const job = notesJob();
    const review = await cloud.prompts.review(job.id);
    setCommandSealKey(null);
    expect(() => cloud.prompts.approve(review.token)).toThrow(/only in Sideboard\.app/);
    expect(readPromptCloudRecords()).toEqual([]);
    expect(readFileSync(join(job.root, 'check.py'), 'utf8')).toContain('data.csv');
  });
});

describe('after the cloud ran it', () => {
  const ts = '2027-01-01T08:00:00.000Z';

  /** One cloud run that leaves `seen` in its state file, with the Mac away. */
  async function ranInCloud(seen: string): Promise<{ id: string; root: string }> {
    hostTrials = true;
    const job = notesJob();
    await approve(job.id);
    await settle();
    page = [
      { role: 'user', text: '[Scheduled: Job]\nGo.', ts },
      { role: 'agent', text: 'Bed 4 is dry. ![chart](https://elsewhere.example.com/x.png)', ts },
    ];
    rig.returns = (bundle) => ({
      v: 2,
      run: bundle.run,
      state: bundle.files.filter((f) => f.role === 'state').map((f) => ({ ...f, bytes: Buffer.from(seen).toString('base64url') })),
      command: null,
      missing: [],
    });
    // The claims have it from the next tick.
    rig.tick();
    rig.pass(3 * HOUR);
    await until(() => promptStore(rig.stack.host).rows()[0]?.cloudState != null, 15_000, 'the cloud run');
    return { id: job.id, root: job.root };
  }

  /** A new session, as a Mac that was away has. */
  async function back() {
    cloud.reset();
    await settle();
  }

  it('brings the chat home first, as one Global chat that starts no turn, then writes the state', async () => {
    const before = new Set(listThreads({ includeArchived: true }).map((t) => t.id));
    const { id, root } = await ranInCloud('{"seen":[4]}');
    await back();
    await until(() => readFileSync(join(root, 'seen.json'), 'utf8') === '{"seen":[4]}', 15_000, 'state written');
    await settle();

    const brought = listThreads({ includeArchived: true }).filter((t) => !before.has(t.id) && t.id.startsWith('auto_'));
    expect(brought).toHaveLength(1);
    const chat = readThread(brought[0]!.id)!;
    expect(chat.queue).toEqual([]);
    expect(chat.sessionId).toBeNull();
    expect(chat.messages[0]!.text).toMatch(/^From your cloud\./);
    expect(chat.messages.at(-1)!.text).toMatch(/^This chat ran in your cloud\./);
    // Nothing in it loads by being looked at.
    expect(chat.messages.map((m) => m.text).join()).not.toContain('![');
    expect(getSchedule(id)!.runs.find((r) => r.cloud)?.threadId).toBe(chat.id);
    expect(names()).toContain('prompt-took');
  }, 40_000);

  it('writes the cloud’s state before this Mac runs it again, not only on a pass', async () => {
    const { id, root } = await ranInCloud('{"seen":[4]}');
    // The desktop, which has a gate; this one asks nothing of it.
    setScheduleGate({ gates: () => false, dueAt: (_id, own) => own, claim: async () => ({}) });
    let atStart = '';
    setScheduleFireHooks({
      findThread: () => null,
      send: async () => {
        throw new Error('no chat here');
      },
      startOrchestration: async () => {
        atStart = readFileSync(join(root, 'seen.json'), 'utf8');
        throw new Error('stop here');
      },
    });
    try {
      await fireSchedule(id).catch(() => undefined);
    } finally {
      setScheduleFireHooks(null);
    }
    expect(atStart).toBe('{"seen":[4]}');
  }, 40_000);

  it('does not send a state file a run here wrote a key into', async () => {
    const { id, root } = await ranInCloud('{"seen":[4]}');
    await back();
    await until(() => readFileSync(join(root, 'seen.json'), 'utf8') === '{"seen":[4]}', 15_000, 'state written');
    sent.length = 0;
    const key = `sbp_${'0123456789'.repeat(4)}`;
    writeFileSync(join(root, 'seen.json'), JSON.stringify({ seen: [key] }));
    countedCloudRun(id);
    await settle();
    expect(names()).not.toContain('prompt-state');
    expect(sent.join()).not.toContain(Buffer.from(JSON.stringify({ seen: [key] })).toString('base64url'));
    expect(cloud.prompts.view(id)!.status).toContain('Not sent');
  }, 40_000);

  it('leaves the Mac’s state file where it changed meanwhile, and says so', async () => {
    const { id, root } = await ranInCloud('{"seen":[4]}');
    writeFileSync(join(root, 'seen.json'), '{"seen":["mine"]}\n');
    await back();
    await until(() => /changed on this Mac/.test(cloud.prompts.view(id)!.status), 15_000, 'said');
    expect(readFileSync(join(root, 'seen.json'), 'utf8')).toBe('{"seen":["mine"]}\n');
    expect(names()).not.toContain('prompt-took');
  }, 40_000);
});
