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

  /** A pane one wait built: `text` is the log's lines up to `to`. */
  const read = (text: string, to: number) => ({
    content: text,
    chunks: [{ from: 0, to, text }],
  });
  const log = (lines: string[]) => `${lines.join('\n')}\n`;
  const numbered = (count: number) => Array.from({ length: count }, (_, i) => `L${i}`);

  it('leaves a longer on-screen log in place when it already has the file', () => {
    const shown = read('older\nline 1\nline 2', 3);
    expect(followLogContent(shown, log(['older', 'line 1', 'line 2']))).toBe(shown.content);
  });

  it('appends only the new lines when a tail window slides', () => {
    expect(followLogContent(read('a\nb\nc\nd', 4), log([...'abcde']))).toBe('a\nb\nc\nd\ne');
    const merged = followLogContent(read(numbered(80).join('\n'), 80), log(numbered(85)));
    expect(merged).toBe(numbered(85).join('\n'));
  });

  it('replaces the pane when the next tail shares no lines', () => {
    // No wait placed these lines in the log.
    expect(followLogContent({ content: 'old 1\nold 2' }, 'new 1\nnew 2')).toBe('new 1\nnew 2');
    // The log ran past the pane.
    const later = followLogContent(read('L0\nL1', 2), log(numbered(100)));
    expect(later).toBe(numbered(100).slice(-80).join('\n'));
    expect(parseExitCode('0\n')).toBe(0);
    expect(parseExitCode('still going')).toBeNull();
  });
});

describe('following a log in a pane that holds a note', () => {
  const lines = (...all: string[]) => `${all.join('\n')}\n`;
  /** A pane: what one wait read, then a `present_artifact` note. */
  const follow = (read: string[], log: string) =>
    applyDetachedJobSnapshot(
      {
        ...running,
        content: [...read, 'status note'].join('\n'),
        chunks: [
          ...(read.length ? [{ from: 0, to: read.length, text: read.join('\n') }] : []),
          { call: 'p1', text: 'status note' },
        ],
      },
      { log, exitCode: null },
    ).content;

  it('adds every line after the ones the pane read, however often they repeat', () => {
    expect(follow(['start'], lines('start', 'error', 'start', 'end'))).toBe(
      'start\nstatus note\nerror\nstart\nend',
    );
  });

  it('keeps a note that came before any output', () => {
    expect(follow([], lines('a 1', 'ok'))).toBe('status note\na 1\nok');
  });

  it('keeps the pane when the tail has moved past it', () => {
    const later = Array.from({ length: 100 }, (_, i) => `c ${i}`);
    expect(follow(['a 1'], lines('a 1', ...later))).toBe(
      ['a 1', 'status note', ...later.slice(-80)].join('\n'),
    );
  });

  it('adds nothing when the file it last read is older than the pane', () => {
    expect(follow(['a 1', 'ok', 'c 1', 'ok'], lines('a 1', 'ok', 'c 1'))).toBe(
      'a 1\nok\nc 1\nok\nstatus note',
    );
  });
});
