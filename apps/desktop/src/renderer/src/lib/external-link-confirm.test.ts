import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerExternalLink,
  externalLinkHref,
  externalLinkParts,
  QUIET_AFTER_CANCEL_MS,
  requestExternalLink,
} from './external-link-confirm';

const openExternal = vi.fn(async (_url: string) => {});
(globalThis as { window?: unknown }).window = { sideboard: { openExternal } };

/** Ids count up from 1 for each request that reached the dialog. */
let shown = 0;
const answer = (open: boolean) => answerExternalLink(++shown, open);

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
