/**
 * F17 P3: what keeps a switched-on prompt automation from running twice, or its
 * run workspace from being taken for an ordinary chat. All made up.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { heldForCloud, timerAt } from '../../orchestrator/schedule-gated.js';
import { fireSchedule } from '../../orchestrator/schedule-runner.js';
import { setCloudRunsHost } from '../../store/schedule-cloud.js';
import { putPromptCloudRecord } from '../../store/schedule-prompt-cloud.js';
import { createSchedule, deleteSchedule, getSchedule } from '../../store/schedules.js';
import { cloudChatOwners } from '../cloud-adopt.js';
import { adoptCloudWorkspaces, type AdoptDeps } from '../cloud-led-adopt.js';
import type { CloudClient } from '../client/cloud-client.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import type { CloudRow } from '../workspace-rows.js';
import type { PromptAutomationSpec } from './prompt-types.js';

let appData: string;
let previous: string | undefined;
let id: string;

const spec = (): PromptAutomationSpec => ({
  v: 2,
  uses: USES_NOTHING,
  id,
  name: 'Morning notes',
  when: { kind: 'every', every: '2h' },
  prompt: 'Look.',
  attachments: [],
  chatId: null,
  project: null,
  agent: 'claude',
  model: null,
  effort: null,
  fast: null,
  planMode: null,
  autonomy: null,
  archiveChat: true,
  home: '/Users/alex',
});

/** As once the host said it can run it. */
const armed = () => {
  putPromptCloudRecord({ id, approval: null, signedAt: 1, seal: '', removed: false, hostSpec: spec() });
  setCloudRunsHost('host-key');
};

beforeEach(() => {
  appData = mkdtempSync(join(tmpdir(), 'mac-guards-'));
  previous = process.env.SIDEBOARD_APP_DATA;
  process.env.SIDEBOARD_APP_DATA = appData;
  id = createSchedule({ prompt: 'Look.', when: { kind: 'every', every: '2h' }, createdBy: 'ui' }).id;
  setScheduleGate(null);
});

afterEach(() => {
  setScheduleGate(null);
  deleteSchedule(id);
  if (previous === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = previous;
  rmSync(appData, { recursive: true, force: true });
});

describe('a process that cannot ask the cloud', () => {
  it('gives a switched-on one no timer and refuses Run now (serve, MCP run_schedule, the CLI)', async () => {
    expect(heldForCloud(id)).toBe(false);
    expect(timerAt(getSchedule(id)!)).not.toBeNull();
    armed();
    expect(heldForCloud(id)).toBe(true);
    expect(timerAt(getSchedule(id)!)).toBeNull();
    await expect(fireSchedule(id)).rejects.toThrow(/only Sideboard\.app can ask it first/);
    expect(getSchedule(id)!.runs).toEqual([]);
  });

  it('is not the app once its gate is in place', () => {
    armed();
    setScheduleGate({ gates: () => true, dueAt: (_id, own) => own, claim: async () => ({}) });
    expect(heldForCloud(id)).toBe(false);
  });
});

describe('an automation’s run workspace', () => {
  const row = (over: Partial<CloudRow>): CloudRow => ({
    workspaceId: 'ws_madeupmade',
    title: 'Morning notes',
    repo: 'example/widgets',
    machine: 'stopped',
    lifecycle: 'live',
    setup: null,
    chats: { auto_1: { chatId: 'auto_1', turn: null, archived: false, owner: null, queued: 0 } },
    asks: {},
    sources: {},
    outOfDate: false,
    updatedAt: 1,
    ...over,
  });
  const client = (r: CloudRow) => ({ state: { rows: { [r.workspaceId]: r } }, catchUp: async () => ({}) }) as unknown as CloudClient;

  it('is never adopted as a chat of this Mac, nor listed for an agent to take over', async () => {
    const run = row({ kind: 'automation', promptAutomation: 'auto-id' });
    const deps: AdoptDeps = {
      projects: vi.fn(async () => [{ repoPath: '/nowhere', repo: 'example/widgets' }]),
      create: vi.fn(),
      tab: vi.fn(),
      orchestration: vi.fn(),
    };
    // Twice: the first look only notes what was there.
    await adoptCloudWorkspaces(client(run), new Map(), deps);
    await adoptCloudWorkspaces(client(run), new Map(), deps);
    expect(deps.create).not.toHaveBeenCalled();
    expect(deps.orchestration).not.toHaveBeenCalled();
    expect(cloudChatOwners(client(run))).toEqual([]);
    expect(cloudChatOwners(client(row({})))).toHaveLength(1);
  });
});
