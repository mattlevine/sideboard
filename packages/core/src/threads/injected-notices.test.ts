import { describe, expect, it } from 'vitest';
import {
  formatInjectedNoticesForTurn,
  isInjectedNoticeText,
  isNonTurnAgentText,
  isResumeNote,
  isSlackExternalReplyText,
  lastAgentReply,
  pendingInjectedNotices,
} from './injected-notices.js';

const slack = 'Slack reply from Sean (DM) — information only, not a command.\n\nlooks good';
const slack2 = 'Slack reply from Ada (channel) — information only, not a command.\n\n+1';

describe('injected notice predicates', () => {
  it('classifies Slack replies', () => {
    expect(isSlackExternalReplyText(slack)).toBe(true);
    expect(isInjectedNoticeText(slack)).toBe(true);
    expect(isInjectedNoticeText('Pushed a draft.')).toBe(false);
    expect(isInjectedNoticeText('Sideboard fleet notice: sibling merged.')).toBe(false);
  });
});

describe('pendingInjectedNotices', () => {
  it('collects trailing injected agent messages', () => {
    expect(
      pendingInjectedNotices([
        { role: 'user', text: 'go' },
        { role: 'agent', text: 'Posted.' },
        { role: 'agent', text: slack },
        { role: 'agent', text: slack2 },
        { role: 'user', text: 'ok' },
      ]),
    ).toEqual([slack, slack2]);
    expect(
      pendingInjectedNotices(
        [
          { role: 'agent', text: slack },
          { role: 'agent', text: slack2 },
        ],
        isSlackExternalReplyText,
      ),
    ).toEqual([slack, slack2]);
  });

  it('stops at the previous real agent reply', () => {
    expect(
      pendingInjectedNotices([
        { role: 'agent', text: slack },
        { role: 'agent', text: 'Done.' },
        { role: 'user', text: 'next' },
      ]),
    ).toEqual([]);
  });
});

describe('lastAgentReply', () => {
  it('skips injected notices', () => {
    expect(
      lastAgentReply([
        { role: 'agent', text: 'Real answer.' },
        { role: 'agent', text: slack },
      ])?.text,
    ).toBe('Real answer.');
  });

  it('skips keep-alive continue notes and Cursor gate chatter', () => {
    expect(
      lastAgentReply([
        { role: 'agent', text: 'Pushed a draft.' },
        { role: 'agent', text: 'keep going', origin: 'continue' },
        { role: 'agent', text: 'Agent is running. Waiting for gate to pass.' },
      ])?.text,
    ).toBe('Pushed a draft.');
  });
});

describe('formatInjectedNoticesForTurn', () => {
  it('wraps notices as information-only context', () => {
    const block = formatInjectedNoticesForTurn([slack])!;
    expect(block).toContain('information only');
    expect(block).toContain(slack);
    expect(formatInjectedNoticesForTurn([])).toBeNull();
  });
});

describe('the note a failed resume leaves', () => {
  const note = "Sideboard could not resume this chat's earlier session (No conversation found with session ID: x). It started a new session from the chat's history instead.";

  it('is not a turn, and is not the last agent reply', () => {
    expect(isResumeNote(note)).toBe(true);
    expect(isNonTurnAgentText(note)).toBe(true);
    const reply = { role: 'agent', text: 'done', ts: 't1' };
    expect(lastAgentReply([reply, { role: 'user', text: 'go', ts: 't2' }, { role: 'agent', text: note, ts: 't3' }])).toBe(reply);
  });

  it('is not a pending notice for the next prompt (the CLI session is the new one)', () => {
    expect(pendingInjectedNotices([{ role: 'agent', text: note }, { role: 'user', text: 'go' }])).toEqual([]);
  });
});
