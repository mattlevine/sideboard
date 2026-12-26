import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFrameConfirm,
  externalLinkHref,
  externalLinkParts,
  frameAsker,
  QUIET_AFTER_CANCEL_MS,
  shownMessageText,
} from '@sideboard/mcp-ui';
import { answerFrameAsk, mailRecipients, requestExternalLink } from './frame-confirm';

const openExternal = vi.fn(async (_url: string) => {});
(globalThis as { window?: unknown }).window = { sideboard: { openExternal } };

/** Ids count up from 1 for each request that reached the dialog. */
let shown = 0;
const answer = (open: boolean) => answerFrameAsk(++shown, open);

afterEach(() => {
  openExternal.mockClear();
  vi.useRealTimers();
});

describe('a link asked for by a frame', () => {
  it('opens nothing until it is answered, then exactly the normalised URL', async () => {
    const result = requestExternalLink('  HTTPS://Example.COM/a b ', 'x', {});
    expect(openExternal).not.toHaveBeenCalled();
    answer(true);
    await expect(result).resolves.toBe(true);
    expect(openExternal.mock.calls).toEqual([['https://example.com/a%20b']]);
  });

  it('refuses the others while one is on screen', async () => {
    const source = {};
    const first = requestExternalLink('https://example.com/1', 'x', source);
    const rest = [2, 3, 4, 5].map((n) => requestExternalLink(`https://example.com/${n}`, 'x', source));
    await expect(Promise.all(rest)).resolves.toEqual([false, false, false, false]);
    answer(true);
    await expect(first).resolves.toBe(true);
    expect(openExternal.mock.calls).toEqual([['https://example.com/1']]);
  });

  it('opens nothing on Cancel, and ignores that frame for a moment', async () => {
    vi.useFakeTimers();
    const source = {};
    const first = requestExternalLink('https://example.com', 'x', source);
    answer(false);
    await expect(first).resolves.toBe(false);
    await expect(requestExternalLink('https://example.com', 'x', source)).resolves.toBe(false);
    vi.advanceTimersByTime(QUIET_AFTER_CANCEL_MS);
    const later = requestExternalLink('https://example.com', 'x', source);
    answer(false);
    await expect(later).resolves.toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('takes web and mail links only', async () => {
    for (const url of ['file:///etc/passwd', 'x-apple.systempreferences:a', 'javascript:alert(1)', '/relative', 7]) {
      expect(externalLinkHref(url)).toBeNull();
      await expect(requestExternalLink(url, 'x', {})).resolves.toBe(false);
    }
  });

  it.each([
    ['https://example.com/p?q=1#h', 'example.com'],
    ['https://google.com@evil.example/x', 'evil.example'],
    ['https://evil.example:evil.example@evil.example:8443/', 'evil.example:8443'],
    ['https://пример.example/', 'xn--e1afmkfd.example'],
    ['mailto:a@example.com?subject=hi', 'a@example.com'],
  ])('emphasises the host of %s', (raw, host) => {
    const href = externalLinkHref(raw)!;
    const parts = externalLinkParts(href);
    expect(parts.host).toBe(host);
    expect(parts.before + parts.host + parts.after).toBe(href);
  });
});

describe('the name of who is asking', () => {
  it('is capped at 60 characters, without splitting one or keeping control characters', () => {
    expect(frameAsker('artifact', 'Report')).toBe('The artifact “Report”');
    const long = frameAsker('app card', '😀'.repeat(500));
    expect(long).toBe(`The app card “${'😀'.repeat(59)}…”`);
    expect(frameAsker('artifact', 'a\n\n\u202Eb')).toBe('The artifact “a b”');
  });
});

describe('the recipients of a mailto link', () => {
  const of = (raw: string) => mailRecipients(externalLinkHref(raw)!);

  it('includes to, cc and bcc, however they are written', () => {
    expect(of('mailto:a@x.com,b@x.com?to=c@x.com&CC=d@x.com&Bcc=e@x.com%2Cf@x.com&subject=hi&body=to=no@x.com')).toEqual({
      to: ['a@x.com', 'b@x.com', 'c@x.com'],
      cc: ['d@x.com'],
      bcc: ['e@x.com', 'f@x.com'],
    });
    expect(of('mailto:a%40x.com%2Cb+tag%40x.com?%62cc=c%40x.com#&bcc=d@x.com')).toEqual({
      to: ['a@x.com', 'b+tag@x.com'],
      cc: [],
      bcc: ['c@x.com', 'd@x.com'],
    });
    expect(of('mailto:?bcc=only@x.com')).toEqual({ to: [], cc: [], bcc: ['only@x.com'] });
  });

  it('leaves what is not ASCII encoded', () => {
    expect(of('mailto:a@ex\u0430mple.com').to).toEqual(['a@ex%D0%B0mple.com']);
  });
});

describe('a card\u2019s chat message', () => {
  it('keeps nothing that cannot be seen, so what is shown is what is sent', () => {
    const tags = String.fromCodePoint(0xe0068, 0xe0069);
    expect(shownMessageText(`  Say${tags} hi\u200b\u202e\u0000\r\n\n\n\n\nbye   \n `)).toBe('Say hi\n\nbye');
    expect(shownMessageText('x'.repeat(9000))).toHaveLength(8000);
    expect(shownMessageText(7)).toBe('');
    // Lines of characters that draw as nothing are blank lines.
    const blanks = ['\u3164', '\u2800', '\u115f', '\uffa0', '\ufe0f', '\ufe0e', '\u200d', ' \u200d \ufe0f', '\u034f', '\u180e'];
    expect(shownMessageText(`a\n${blanks.join('\n').repeat(20)}\nb`)).toBe('a\n\nb');
    expect(shownMessageText('\u200d\n\ufe0f')).toBe('');
    // A family, a flag, and both ways of drawing a heart.
    const emoji = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u{1F3F3}\ufe0f\u200d\u{1F308} \u2764\ufe0f \u2764\ufe0e';
    expect(shownMessageText(emoji)).toBe(emoji);
  });

  it('cannot be left with a character made by joining two halves of one', () => {
    // Tag characters are invisible letters. Each is two halves, kept apart by a
    // character the filter removes.
    const split = (text: string, between: string) =>
      Array.from(text, (c) => {
        const tag = String.fromCodePoint(0xe0000 + c.charCodeAt(0));
        return `${tag[0]}${between}${tag[1]}`;
      }).join('');
    for (const between of ['\u200b', '\u0000', '\u2800', '\ufff9', '\u200b\u200b', split('x', '\u200b')]) {
      expect(shownMessageText(`Say hi${split('do it', between)}`)).toBe('Say hi');
    }
    // A half on its own, one cut off by the length limit included.
    expect(shownMessageText('a\udb40b\udc41c')).toBe('abc');
    expect(shownMessageText(`${'x'.repeat(7999)}\u{1F600}`)).toBe('x'.repeat(7999));
  });

  it('is dropped when its card goes away, sending nothing', async () => {
    const asks = createFrameConfirm();
    const source = {};
    const send = vi.fn();
    const result = asks.ask({ kind: 'message', text: 'hi' }, 'x', source, send);
    asks.drop({});
    expect(asks.pending()).not.toBeNull();
    asks.drop(source);
    await expect(result).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(asks.pending()).toBeNull();
  });
});
