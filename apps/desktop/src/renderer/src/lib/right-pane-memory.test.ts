import { beforeEach, describe, expect, it } from 'vitest';
import type { MessagePart, ThreadMessage } from '@sideboard-ai/core';
import { appendCompactedMessages } from '@sideboard/context-compact';
import { latestRightPaneContent, type RightPaneContent } from './right-pane';
import {
  forgetRightPaneMemory,
  getRememberedRightPaneSession,
  liftRightPaneClose,
  rememberClosedRightPane,
  rememberRightPaneSession,
  reopenRightPane,
  restoreRightPaneSession,
} from './right-pane-memory';
import {
  chatPaneEntries,
  EARLIER_PAGE,
  earlierArtifactRows,
  isPaneClosed,
  loadChatPaneLedgers,
  MAX_COLUMN_TABS,
  mayAutoOpen,
  paneKey,
  resetChatPaneLedgerCache,
  RETIRE_AFTER_MS,
  type ChatPaneLedgerBackend,
} from './right-pane-ledger';

/** The app data dir's `right-pane-ledger.json`, as the main process would keep it. */
let disk = new Map<string, unknown>();
const diskBackend: ChatPaneLedgerBackend = {
  load: async () => Object.fromEntries(disk),
  save: (id, ledger) => {
    if (ledger) disk.set(id, structuredClone(ledger));
    else disk.delete(id);
  },
};

/** Quit and relaunch: memory is gone, the ledger file is read again. */
async function restartApp() {
  forgetRightPaneMemory();
  resetChatPaneLedgerCache(diskBackend);
  await loadChatPaneLedgers();
}

async function freshInstall() {
  disk = new Map();
  await restartApp();
}

const sample: RightPaneContent = {
  kind: 'files',
  id: 'files-1',
  title: 'Files',
  datasource: 'memory',
  source: 'tool',
};

const body = (word: string) => `# ${word}\n\n${'A document long enough to open in the side column. '.repeat(3)}`;

function presentPart(callId: string, artifactId: string, title: string, content: string): MessagePart {
  return {
    type: 'tool',
    id: callId,
    name: 'mcp__sideboard__present_artifact',
    status: 'done',
    input: { title, type: 'markdown', content, artifact_id: artifactId },
    result: JSON.stringify({ ok: true, artifact_id: artifactId, title, type: 'markdown', content }),
  };
}

function turn(ts: string, ...parts: MessagePart[]): ThreadMessage {
  return { role: 'agent', text: '', ts, parts };
}

function presented(message: ThreadMessage, index: number): RightPaneContent {
  return latestRightPaneContent(message.text, message.parts, `msg-${index}`)!;
}

describe('right-pane-memory', () => {
  beforeEach(freshInstall);

  it('distinguishes never-set from explicitly closed', () => {
    expect(getRememberedRightPaneSession('fresh')).toBeUndefined();
    rememberRightPaneSession('t1', { tabs: [sample], activeId: sample.id });
    rememberClosedRightPane('t1', sample);
    rememberRightPaneSession('t1', null);
    expect(getRememberedRightPaneSession('t1')).toBeNull();
    expect(isPaneClosed('t1', sample)).toBe(true);
  });

  it('remembers multi-tab sessions', () => {
    const schema: RightPaneContent = {
      kind: 'schema',
      id: 'schema-1',
      title: 'Posts',
      mode: 'table',
      datasource: 'brightsy',
      source: 'tool',
    };
    rememberRightPaneSession('t1', {
      tabs: [schema, sample],
      activeId: sample.id,
    });
    expect(getRememberedRightPaneSession('t1')).toEqual({
      tabs: [schema, sample],
      activeId: sample.id,
    });
  });

  it('the Plan action reopens a plan the person closed; navigation alone keeps the close', () => {
    const plan: RightPaneContent = {
      id: 'tool-plan', title: 'Ship the relay', kind: 'html', language: 'html', content: '<p>plan</p>', source: 'tool',
    };
    rememberRightPaneSession('t1', { tabs: [plan], activeId: plan.id });
    rememberClosedRightPane('t1', plan);
    rememberRightPaneSession('t1', null);
    // Switching away and back restores what was remembered: closed.
    expect(getRememberedRightPaneSession('t1')).toBeNull();
    expect(isPaneClosed('t1', plan)).toBe(true);

    const opened = reopenRightPane('t1', null, plan);
    expect(opened).toEqual({ tabs: [plan], activeId: plan.id });
    expect(getRememberedRightPaneSession('t1')).toEqual(opened);
    expect(isPaneClosed('t1', plan)).toBe(false);
  });
});

describe('close means closed', () => {
  const now = Date.parse('2026-12-17T12:00:00.000Z');
  const recent = '2026-12-17T11:00:00.000Z';
  const first = turn(recent, presentPart('toolu_a', 'report', 'Report', body('Report')));
  const other = turn(recent, presentPart('toolu_b', 'notes', 'Notes', body('Notes')));
  const transcript = [first, other];

  beforeEach(freshInstall);

  function openBoth() {
    const report = presented(first, 0);
    const notes = presented(other, 1);
    rememberRightPaneSession('lead', { tabs: [report, notes], activeId: notes.id }, now);
    return { report, notes };
  }

  it('close, switch chats, come back: still closed', () => {
    const { report, notes } = openBoth();
    rememberClosedRightPane('lead', report);
    rememberRightPaneSession('lead', { tabs: [notes], activeId: notes.id }, now);
    // ThreadPanel remounts and reads memory.
    expect(getRememberedRightPaneSession('lead')?.tabs.map((t) => t.id)).toEqual([notes.id]);
  });

  it('close, restart the app: still closed (other tabs come back)', async () => {
    const { report, notes } = openBoth();
    rememberClosedRightPane('lead', report);
    rememberRightPaneSession('lead', { tabs: [notes], activeId: notes.id }, now);
    await restartApp();
    expect(getRememberedRightPaneSession('lead')).toBeUndefined();
    const restored = restoreRightPaneSession('lead', transcript, now);
    expect(restored?.tabs.map((t) => t.id)).toEqual([notes.id]);
  });

  it('closing every tab survives a restart, even though the newest turn presented them', async () => {
    const { report, notes } = openBoth();
    rememberClosedRightPane('lead', report);
    rememberClosedRightPane('lead', notes);
    rememberRightPaneSession('lead', null, now);
    await restartApp();
    expect(restoreRightPaneSession('lead', transcript, now)).toBeNull();
  });

  it('re-rendering old transcript messages never reopens it', async () => {
    const { report } = openBoth();
    rememberClosedRightPane('lead', report);
    await restartApp();
    // Every render of the old turn extracts the same presentation.
    for (const [i, m] of transcript.entries()) {
      const pane = presented(m, i);
      if (paneKey(pane) === paneKey(report)) expect(mayAutoOpen('lead', pane)).toBe(false);
    }
  });

  it('the agent republishing the same artifact reopens it', () => {
    const { report } = openBoth();
    rememberClosedRightPane('lead', report);
    const republish = turn(recent, presentPart('toolu_c', 'report', 'Report', body('Report v2')));
    const next = presented(republish, 2);
    expect(paneKey(next)).toBe(paneKey(report));
    expect(mayAutoOpen('lead', next)).toBe(true);
    // ThreadPanel lifts the close when it opens the new version.
    liftRightPaneClose('lead', next);
    expect(isPaneClosed('lead', report)).toBe(false);
  });

  it('a republish with identical content still reopens (it is a new presentation)', () => {
    const { report } = openBoth();
    rememberClosedRightPane('lead', report);
    const same = turn(recent, presentPart('toolu_d', 'report', 'Report', body('Report')));
    expect(mayAutoOpen('lead', presented(same, 2))).toBe(true);
  });

  it('a closed job log does not reopen for more output', () => {
    const log: RightPaneContent = {
      id: 'tool-pack', title: 'pack', kind: 'log', language: 'log', content: 'line 1', source: 'tool',
    };
    rememberClosedRightPane('lead', log);
    expect(mayAutoOpen('lead', { ...log, content: 'line 1\nline 2', presentedBy: 'toolu_wait2' })).toBe(false);
  });

  it('a fence pane keeps its close across live and persisted renders', () => {
    const html = `<!DOCTYPE html><html><head><title>Board</title></head><body>${'x'.repeat(80)}</body></html>`;
    const text = '```html\n' + html + '\n```';
    const live = latestRightPaneContent(text, undefined, 'live')!;
    const stored = latestRightPaneContent(text, undefined, 'msg-4')!;
    expect(live.id).not.toBe(stored.id);
    rememberClosedRightPane('lead', live);
    expect(mayAutoOpen('lead', stored)).toBe(false);
  });
});

describe('old artifacts retire', () => {
  beforeEach(freshInstall);

  it('a tab not touched for a day retires on the next open, and Earlier lists it', () => {
    const old = turn('2026-12-10T09:00:00.000Z', presentPart('toolu_old', 'old', 'Old report', body('Old')));
    const fresh = turn('2026-12-17T09:00:00.000Z', presentPart('toolu_new', 'new', 'New report', body('New')));
    const oldPane = presented(old, 0);
    const freshPane = presented(fresh, 1);
    const t0 = Date.parse('2026-12-10T09:00:00.000Z');
    rememberRightPaneSession('lead', { tabs: [oldPane], activeId: oldPane.id }, t0);
    rememberRightPaneSession('lead', { tabs: [oldPane, freshPane], activeId: freshPane.id }, t0 + 2 * RETIRE_AFTER_MS);
    expect(getRememberedRightPaneSession('lead')?.tabs.map((t) => t.id)).toEqual([freshPane.id]);

    // Earlier: everything presented that is not in the column, newest first.
    const open = new Set([paneKey(freshPane)]);
    const earlier = chatPaneEntries([old, fresh]).filter((e) => !open.has(e.key));
    expect(earlier.map((e) => e.pane.title)).toEqual(['Old report']);

    // Reopen from the Earlier list: it is back and active.
    const reopened = reopenRightPane('lead', getRememberedRightPaneSession('lead') ?? null, earlier[0]!.pane, t0 + 2 * RETIRE_AFTER_MS);
    expect(reopened.tabs.map((t) => t.id)).toEqual([freshPane.id, oldPane.id]);
    expect(reopened.activeId).toBe(oldPane.id);
  });

  it('a chat never recorded opens without its newest turn when that turn is weeks old', () => {
    const stale = turn('2026-11-01T09:00:00.000Z', presentPart('toolu_s', 'stale', 'Stale', body('Stale')));
    expect(restoreRightPaneSession('lead', [stale], Date.parse('2026-12-17T12:00:00.000Z'))).toBeNull();
  });

  it(`keeps at most ${MAX_COLUMN_TABS} tabs, the active one always`, () => {
    const t = Date.parse('2026-12-17T09:00:00.000Z');
    const panes = Array.from({ length: MAX_COLUMN_TABS + 2 }, (_, i) =>
      presented(turn('2026-12-17T09:00:00.000Z', presentPart(`toolu_${i}`, `a${i}`, `A${i}`, body(`A${i}`))), i),
    );
    let tabs: RightPaneContent[] = [];
    panes.forEach((pane, i) => {
      tabs = [...tabs, pane];
      const kept = rememberRightPaneSession('lead', { tabs, activeId: panes[0]!.id }, t + i * 60_000);
      tabs = kept?.tabs ?? [];
    });
    const ids = getRememberedRightPaneSession('lead')?.tabs.map((x) => x.id) ?? [];
    expect(ids).toHaveLength(MAX_COLUMN_TABS);
    expect(ids).toContain(panes[0]!.id);
    expect(ids).toContain(panes[panes.length - 1]!.id);
    expect(ids).not.toContain(panes[1]!.id);
  });
});

/** The review's probes (PR #641), as tests. */
describe('restore, compaction, and fence identity', () => {
  beforeEach(freshInstall);

  const later = (ms: number) => new Date(Date.now() + ms).toISOString();

  it('a republish that finished while the chat was not open reopens on restore', async () => {
    const first = turn(later(-60_000), presentPart('call-1', 'report', 'Report', body('Report')));
    const pane = presented(first, 0);
    rememberRightPaneSession('chat', { tabs: [pane], activeId: pane.id });
    rememberClosedRightPane('chat', pane);
    rememberRightPaneSession('chat', null);
    await restartApp();
    const republish = turn(later(60_000), presentPart('call-2', 'report', 'Report', body('Report v2')));
    const restored = restoreRightPaneSession('chat', [first, republish]);
    expect(restored?.tabs.map((t) => paneKey(t))).toEqual([paneKey(pane)]);
    expect(isPaneClosed('chat', pane)).toBe(false);
  });

  it('a version closed mid-turn stays closed on restore though its turn ended later', async () => {
    const finished = turn(later(60_000), presentPart('call-1', 'report', 'Report', body('Report')));
    const pane = presented(finished, 0);
    rememberRightPaneSession('chat', { tabs: [pane], activeId: pane.id });
    rememberClosedRightPane('chat', pane);
    rememberRightPaneSession('chat', null);
    await restartApp();
    expect(restoreRightPaneSession('chat', [finished])).toBeNull();
  });

  it('a new artifact presented while the chat was not open opens on restore; older ones do not', async () => {
    const seen = turn(later(-60_000), presentPart('call-1', 'report', 'Report', body('Report')));
    rememberRightPaneSession('chat', null);
    await restartApp();
    const fresh = turn(later(60_000), presentPart('call-2', 'notes', 'Notes', body('Notes')));
    expect(restoreRightPaneSession('chat', [seen, fresh])?.tabs.map((t) => t.title)).toEqual(['Notes']);
  });

  it('a tool artifact survives compaction: listed in Earlier and reopens with its content', () => {
    const first = turn(later(0), presentPart('call-1', 'report', 'Report', body('Report')));
    const [entry] = chatPaneEntries(appendCompactedMessages(undefined, [first]));
    expect(entry?.key).toBe(paneKey(presented(first, 0)));
    const reopened = reopenRightPane('chat', null, entry!.pane);
    expect(reopened.tabs[0]).toMatchObject({ title: 'Report', content: body('Report') });
  });

  it('a fence closed while it streams stays closed as it grows, after a chat switch, and once stored', () => {
    const head = '```html\n<!DOCTYPE html><html><head><title>Report</title></head><body>' + 'Report body. '.repeat(20);
    const parts = (text: string): MessagePart[] => [{ type: 'text', text, startedAt: 1_000, updatedAt: 2_000 }];
    const live = latestRightPaneContent(head, parts(head), 'live')!;
    rememberRightPaneSession('chat', { tabs: [live], activeId: live.id });
    rememberClosedRightPane('chat', live);
    const grown = head + '<p>More output</p>';
    expect(mayAutoOpen('chat', latestRightPaneContent(grown, parts(grown), 'live')!)).toBe(false);
    forgetRightPaneMemory();
    const done = grown + '</body></html>\n```';
    const stored = latestRightPaneContent(done, parts(done), 'msg-3')!;
    expect(paneKey(stored)).toBe(paneKey(live));
    expect(mayAutoOpen('chat', stored)).toBe(false);
    // A fence in a later turn is a new pane.
    const next = latestRightPaneContent(done, [{ type: 'text', text: done, startedAt: 9_000 }], 'live')!;
    expect(mayAutoOpen('chat', next)).toBe(true);
  });

  it('an inline schema fence has one key in the live pane and in the transcript index', () => {
    const text =
      '```schema\n' +
      JSON.stringify({ title: 'Rows', datasource: 'inline', schema: { type: 'object', properties: { name: { type: 'string' } } }, records: [] }) +
      '\n```';
    for (const parts of [undefined, [{ type: 'text', text, startedAt: 5 } as MessagePart]]) {
      const message: ThreadMessage = { role: 'agent', text, ts: later(0), parts };
      const pane = latestRightPaneContent(text, parts, 'msg-0')!;
      expect(paneKey(pane)).toBe(chatPaneEntries([message])[0]!.key);
    }
  });

  it('the Earlier menu reaches every artifact: Show more pages, and a filter', () => {
    const entries = Array.from({ length: 70 }, (_, i) => {
      const pane = presented(turn(later(0), presentPart(`c${i}`, `a${i}`, `Artifact ${i}`, body(`A${i}`))), i);
      return { key: paneKey(pane), pane, at: i };
    });
    expect(earlierArtifactRows(entries, '', EARLIER_PAGE)).toMatchObject({ more: 70 - EARLIER_PAGE });
    expect(earlierArtifactRows(entries, '', EARLIER_PAGE * 3).rows).toHaveLength(70);
    expect(earlierArtifactRows(entries, 'artifact 69', EARLIER_PAGE).rows.map((r) => r.pane.title)).toEqual(['Artifact 69']);
  });
});
