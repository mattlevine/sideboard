import { describe, expect, it } from 'vitest';
import {
  latestArtifact,
  mergeAppendableArtifact,
  toolShortName,
  type ChatArtifact,
} from './artifacts';
import type { MessagePart } from '@sideboard-ai/core';

describe('job waits from the sideboard_rpc server', () => {
  const part = (tool: string, delta: string, extra: object = {}): MessagePart => ({
    type: 'tool',
    id: 'w1',
    name: `mcp__sideboard_rpc__${tool}`,
    status: 'done',
    input: { id: 'core-test' },
    result: JSON.stringify({ stillRunning: true, status: 'running', id: 'core-test', delta, ...extra }),
  });

  it('strips a server name that holds an underscore', () => {
    expect(toolShortName('mcp__sideboard_rpc__wait_for_job')).toBe('wait_for_job');
    expect(toolShortName('mcp__sideboard_rpc__stop_job')).toBe('stop_job');
    expect(toolShortName('mcp__sideboard__present_artifact')).toBe('present_artifact');
  });

  it.each(['wait_for_job', 'stop_job'])('opens a log pane from %s', (tool) => {
    const merged = latestArtifact('', [part(tool, 'PASS a.test.ts')]);
    expect(merged).toMatchObject({ kind: 'log', id: 'tool-core-test', content: 'PASS a.test.ts' });
  });
});

describe('a held wait’s log in the pane', () => {
  const wait = (id: string, delta: string, from: number, status = 'done'): MessagePart => ({
    type: 'tool',
    id,
    name: 'mcp__sideboard_rpc__wait_for_job',
    status: status as 'done' | 'running',
    input: { id: 'pack' },
    result: JSON.stringify({
      stillRunning: true,
      status: 'running',
      id: 'pack',
      delta,
      fromLine: from,
      toLine: from + delta.split('\n').length,
    }),
  });

  /** Each snapshot of the turn merges into the open tab, as the right pane does. */
  const paint = (tab: ChatArtifact | undefined, parts: MessagePart[]) => {
    const next = latestArtifact('', parts)!;
    return tab ? mergeAppendableArtifact(tab, next) : next;
  };

  it('shows each line once as progress grows and the reply repeats it', () => {
    let tab = paint(undefined, [wait('earlier', 'start', 0)]);
    tab = paint(tab, [wait('w1', 'one', 1, 'running')]);
    tab = paint(tab, [wait('w1', 'one\ntwo', 1, 'running')]);
    tab = paint(tab, [wait('w1', 'one\ntwo\nthree', 1)]);
    tab = paint(tab, [wait('w1', 'one\ntwo\nthree', 1), wait('w2', 'four', 4)]);
    expect(tab.content).toBe('start\none\ntwo\nthree\nfour');
  });

  it('replaces the hold’s earlier version once the cap trims its first lines', () => {
    let tab = paint(undefined, [wait('earlier', 'start', 0)]);
    tab = paint(tab, [wait('w1', 'one\ntwo', 1, 'running')]);
    tab = paint(tab, [wait('w1', '…(1 earlier lines omitted)\ntwo\nthree', 1)]);
    expect(tab.content).toBe('start\n…(1 earlier lines omitted)\ntwo\nthree');
  });

  it('keeps present_artifact lines around a hold without repeating them', () => {
    const note: MessagePart = {
      type: 'tool',
      id: 'p1',
      name: 'present_artifact',
      status: 'done',
      input: { artifact_id: 'pack', type: 'log', title: 'Pack', content: '$ pnpm pack' },
    };
    let tab = paint(undefined, [note]);
    tab = paint(tab, [note, wait('w1', 'one', 1, 'running')]);
    tab = paint(tab, [note, wait('w1', 'one\ntwo', 1)]);
    expect(tab.content).toBe('$ pnpm pack\none\ntwo');
  });

  it('does not add the progress tail again when a wait has no new lines', () => {
    const quiet: MessagePart = {
      type: 'tool',
      id: 'w2',
      name: 'wait_for_job',
      status: 'done',
      input: { id: 'pack' },
      result: JSON.stringify({
        stillRunning: true,
        id: 'pack',
        delta: '',
        progress: 'one\ntwo\n',
        fromLine: 3,
        toLine: 3,
      }),
    };
    expect(latestArtifact('', [wait('w1', 'one\ntwo', 1), quiet])!.content).toBe('one\ntwo');
  });
});

describe('distinct holds always append', () => {
  const wait = (id: string, delta: string, from: number): MessagePart => ({
    type: 'tool',
    id,
    name: 'mcp__sideboard_rpc__wait_for_job',
    status: 'done',
    input: { id: 'pack' },
    result: JSON.stringify({
      stillRunning: true,
      status: 'running',
      id: 'pack',
      delta,
      fromLine: from,
      toLine: from + delta.split('\n').length,
    }),
  });

  it.each([
    ['a chunk that starts with the text so far', 'step 1', 'step 10'],
    ['the same output again', 'ok', 'ok'],
    ['output that ends the text so far', 'a\nb', 'b'],
  ])('keeps %s', (_name, first, second) => {
    const parts = [wait('w1', first, 0), wait('w2', second, first.split('\n').length)];
    const both = `${first}\n${second}`;
    expect(latestArtifact('', parts)!.content).toBe(both);
    // The open tab sees each call as it lands, then the whole turn again.
    const tab = mergeAppendableArtifact(latestArtifact('', [parts[0]!])!, latestArtifact('', parts)!);
    expect(mergeAppendableArtifact(tab, latestArtifact('', parts)!).content).toBe(both);
  });
});

describe('a quiet wait does not repeat the log tail', () => {
  const wait = (id: string, extra: object): MessagePart => ({
    type: 'tool',
    id,
    name: 'wait_for_job',
    status: 'done',
    input: { id: 'pack' },
    result: JSON.stringify({ stillRunning: true, status: 'running', id: 'pack', ...extra }),
  });
  const note: MessagePart = {
    type: 'tool',
    id: 'p1',
    name: 'present_artifact',
    status: 'done',
    input: { artifact_id: 'pack', type: 'log', title: 'Pack', content: 'note' },
  };
  const quiet = wait('w2', { delta: '', progress: 'one\ntwo\n', fromLine: 2, toLine: 2 });

  it('after a status note', () => {
    const first = wait('w1', { delta: 'one\ntwo', fromLine: 0, toLine: 2 });
    expect(latestArtifact('', [first, note, quiet])!.content).toBe('one\ntwo\nnote');
    const tab = latestArtifact('', [first, note])!;
    expect(mergeAppendableArtifact(tab, latestArtifact('', [quiet])!).content).toBe('one\ntwo\nnote');
  });
});

describe('job output is placed by the lines it read', () => {
  const tool = (id: string, name: string, input: object, result?: object): MessagePart => ({
    type: 'tool',
    id,
    name,
    status: 'done',
    input,
    ...(result ? { result: JSON.stringify(result) } : {}),
  });
  const read = (id: string, delta: string, fromLine: number, toLine: number) =>
    tool(id, 'mcp__sideboard_rpc__wait_for_job', { id: 'pack' }, {
      stillRunning: true,
      status: 'running',
      id: 'pack',
      pid: 7,
      delta,
      fromLine,
      toLine,
    });
  const present = (id: string, content: string) =>
    tool(id, 'present_artifact', { artifact_id: 'pack', type: 'log', title: 'Pack', content });

  /** The pane as a finished turn shows it, and as a tab that saw each call land. */
  const panes = (parts: MessagePart[]) => {
    let tab = latestArtifact('', parts.slice(0, 1))!;
    for (let n = 2; n <= parts.length; n++) {
      tab = mergeAppendableArtifact(tab, latestArtifact('', parts.slice(0, n))!);
    }
    return [latestArtifact('', parts)!.content, tab.content];
  };

  it('shows a delta the agent forwards through present_artifact once', () => {
    const parts = [
      read('w1', 'start', 0, 1),
      present('p1', 'start'),
      read('w2', 'passed', 1, 2),
      present('p2', 'passed'),
    ];
    expect(panes(parts)).toEqual(['start\npassed', 'start\npassed']);
  });

  it('shows why a wait failed when it read nothing', () => {
    const missing = tool('w1', 'mcp__sideboard_rpc__wait_for_job', { id: 'pack' }, {
      stillRunning: false,
      failed: true,
      status: 'failed',
      id: 'pack',
      delta: '',
      progress: 'No detached job. Start one first.',
    });
    const both = 'Starting build\nNo detached job. Start one first.';
    expect(panes([present('p1', 'Starting build'), missing])).toEqual([both, both]);
  });

  it('keeps a read that is one blank line', () => {
    const parts = [read('w1', 'a', 0, 1), read('w2', '', 1, 2), read('w3', 'b', 2, 3)];
    expect(panes(parts)).toEqual(['a\n\nb', 'a\n\nb']);
  });
});
