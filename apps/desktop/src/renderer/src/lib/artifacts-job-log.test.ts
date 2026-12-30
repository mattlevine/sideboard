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
  const wait = (id: string, delta: string, holdId: string, status = 'done'): MessagePart => ({
    type: 'tool',
    id,
    name: 'mcp__sideboard_rpc__wait_for_job',
    status: status as 'done' | 'running',
    input: { id: 'pack' },
    result: JSON.stringify({ stillRunning: true, status: 'running', id: 'pack', delta, holdId }),
  });

  /** Each snapshot of the turn merges into the open tab, as the right pane does. */
  const paint = (tab: ChatArtifact | undefined, parts: MessagePart[]) => {
    const next = latestArtifact('', parts)!;
    return tab ? mergeAppendableArtifact(tab, next) : next;
  };

  it('shows each line once as progress grows and the reply repeats it', () => {
    let tab = paint(undefined, [wait('earlier', 'start', 'h0')]);
    tab = paint(tab, [wait('w1', 'one', 'h1', 'running')]);
    tab = paint(tab, [wait('w1', 'one\ntwo', 'h1', 'running')]);
    tab = paint(tab, [wait('w1', 'one\ntwo\nthree', 'h1')]);
    tab = paint(tab, [wait('w1', 'one\ntwo\nthree', 'h1'), wait('w2', 'four', 'h2')]);
    expect(tab.content).toBe('start\none\ntwo\nthree\nfour');
  });

  it('replaces the hold’s earlier version once the cap trims its first lines', () => {
    let tab = paint(undefined, [wait('earlier', 'start', 'h0')]);
    tab = paint(tab, [wait('w1', 'one\ntwo', 'h1', 'running')]);
    tab = paint(tab, [wait('w1', '…(1 earlier lines omitted)\ntwo\nthree', 'h1')]);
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
    tab = paint(tab, [note, wait('w1', 'one', 'h1', 'running')]);
    tab = paint(tab, [note, wait('w1', 'one\ntwo', 'h1')]);
    expect(tab.content).toBe('$ pnpm pack\none\ntwo');
  });

  it('does not add the progress tail again when a wait has no new lines', () => {
    const quiet: MessagePart = {
      type: 'tool',
      id: 'w2',
      name: 'wait_for_job',
      status: 'done',
      input: { id: 'pack' },
      result: JSON.stringify({ stillRunning: true, id: 'pack', delta: '', progress: 'one\ntwo\n' }),
    };
    expect(latestArtifact('', [wait('w1', 'one\ntwo', 'h1'), quiet])!.content).toBe('one\ntwo');
  });
});

describe('distinct holds always append', () => {
  const wait = (id: string, delta: string, holdId: string): MessagePart => ({
    type: 'tool',
    id,
    name: 'mcp__sideboard_rpc__wait_for_job',
    status: 'done',
    input: { id: 'pack' },
    result: JSON.stringify({ stillRunning: true, status: 'running', id: 'pack', delta, holdId }),
  });

  it.each([
    ['a chunk that starts with the text so far', 'step 1', 'step 10'],
    ['the same output again', 'ok', 'ok'],
    ['output that ends the text so far', 'a\nb', 'b'],
  ])('keeps %s', (_name, first, second) => {
    const parts = [wait('w1', first, 'h1'), wait('w2', second, 'h2')];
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
  const quiet = wait('w2', { delta: '', progress: 'one\ntwo\n' });

  it.each([
    ['a held wait', { holdId: 'h1' }],
    ['a single read', {}],
  ])('after a status note that follows %s', (_name, hold) => {
    const first = wait('w1', { delta: 'one\ntwo', ...hold });
    expect(latestArtifact('', [first, note, quiet])!.content).toBe('one\ntwo\nnote');
    const tab = latestArtifact('', [first, note])!;
    expect(mergeAppendableArtifact(tab, latestArtifact('', [quiet])!).content).toBe('one\ntwo\nnote');
  });
});
