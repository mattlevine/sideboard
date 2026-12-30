import { describe, expect, it } from 'vitest';
import type { ChatArtifact } from './artifacts';
import {
  applyDetachedJobSnapshot,
  detachedJobId,
  followLogContent,
  jobLogPaths,
  parseExitCode,
} from './job-log-follow';

const running: ChatArtifact = {
  id: 'tool-gha-release',
  title: 'gha-release',
  kind: 'log',
  language: 'log',
  content: '',
  source: 'tool',
  status: 'running',
};

describe('detached job log follow', () => {
  it('reads the job id from a log artifact', () => {
    expect(detachedJobId(running)).toBe('gha-release');
    expect(detachedJobId({ ...running, kind: 'markdown' })).toBeNull();
    expect(jobLogPaths('gha-release').exit).toBe(
      '.context/.sideboard/detached-jobs/gha-release/exit',
    );
  });

  it('fills an empty pane from the log and marks it done when the process exits', () => {
    const shown = applyDetachedJobSnapshot(running, {
      log: 'release-cli completed success\nrelease-desktop-mac completed success\n',
      exitCode: 0,
    });
    expect(shown.content).toContain('release-desktop-mac completed success');
    expect(shown.status).toBe('ok');
  });

  it('keeps a failed exit as failed and does not duplicate a tail already on screen', () => {
    const withLog = applyDetachedJobSnapshot(running, {
      log: 'line 1\nline 2\n',
      exitCode: null,
    });
    const again = applyDetachedJobSnapshot(withLog, {
      log: 'line 1\nline 2\n',
      exitCode: 1,
    });
    expect(again.content).toBe('line 1\nline 2');
    expect(again.status).toBe('failed');
  });

  it('leaves a longer on-screen log in place when the file tail is already inside it', () => {
    expect(followLogContent('older\nline 1\nline 2', 'line 1\nline 2')).toBe(
      'older\nline 1\nline 2',
    );
  });

  it('appends only the new lines when a tail window slides', () => {
    expect(followLogContent('a\nb\nc\nd', 'b\nc\nd\ne')).toBe('a\nb\nc\nd\ne');
    const first = Array.from({ length: 80 }, (_, i) => `L${i}`).join('\n');
    const next = Array.from({ length: 80 }, (_, i) => `L${i + 5}`).join('\n');
    const merged = followLogContent(first, next);
    expect(merged.split('\n')).toHaveLength(85);
    expect(merged.split('\n').filter((line) => line === 'L10')).toHaveLength(1);
    expect(merged.endsWith('L84')).toBe(true);
  });

  it('replaces the pane when the next tail shares no lines', () => {
    expect(followLogContent('old 1\nold 2', 'new 1\nnew 2')).toBe('new 1\nnew 2');
    expect(parseExitCode('0\n')).toBe(0);
    expect(parseExitCode('still going')).toBeNull();
  });
});

describe('following a log in a pane that holds a note', () => {
  const follow = (content: string, log: string[]) =>
    applyDetachedJobSnapshot(
      {
        ...running,
        content,
        chunks: [
          { call: 'w1', output: true, tail: false, text: 'a 1\nok' },
          { call: 'p1', text: 'status note' },
        ],
      },
      { log: `${log.join('\n')}\n`, exitCode: null },
    ).content;

  it('keeps the note and adds only the lines the pane lacks', () => {
    expect(follow('a 1\nok\nstatus note', ['a 1', 'ok', 'c 1', 'c 2'])).toBe(
      'a 1\nok\nstatus note\nc 1\nc 2',
    );
    const all = 'a 1\nok\nstatus note\nc 1\nok';
    expect(follow(all, ['a 1', 'ok', 'c 1', 'ok'])).toBe(all);
  });

  it('keeps a note that came before any output', () => {
    expect(follow('status note', ['a 1', 'ok'])).toBe('status note\na 1\nok');
  });

  it('keeps the pane when the tail has moved past it', () => {
    const later = Array.from({ length: 100 }, (_, i) => `c ${i}`);
    expect(follow('a 1\nok\nstatus note', ['a 1', 'ok', ...later])).toBe(
      ['a 1', 'ok', 'status note', ...later.slice(-80)].join('\n'),
    );
  });

  it('adds nothing when the pane is ahead of the file it last read', () => {
    const shown = 'a 1\nok\nstatus note\nc 1\nc 2';
    expect(follow(shown, ['a 1', 'ok', 'c 1'])).toBe(shown);
    // The last line also appeared earlier, so it alone must not place the pane.
    expect(follow(`${shown}\nok`, ['a 1', 'ok', 'c 1'])).toBe(`${shown}\nok`);
  });

  it('places the pane after lines a capped wait left out', () => {
    const shown = 'a 1\nok\nstatus note\n…(2 earlier lines omitted)\nc 3';
    expect(follow(shown, ['a 1', 'ok', 'c 1', 'c 2', 'c 3', 'c 4'])).toBe(`${shown}\nc 4`);
  });
});

describe('following a colored log', () => {
  it('matches the pane’s lines whether or not either side has color codes', () => {
    const log = '\u001b[32mtwo\u001b[0m\nthree\n';
    expect(followLogContent('one\ntwo', log)).toBe('one\ntwo\nthree');
    expect(followLogContent('one\n\u001b[32mtwo\u001b[0m', 'two\nthree\n')).toBe('one\ntwo\nthree');
  });
});
