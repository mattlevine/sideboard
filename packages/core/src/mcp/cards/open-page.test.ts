import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CARD_RENDER_JS } from './card-render.js';

const html = readFileSync(new URL('../../../../../site/open/index.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;

/** Run the page's script at this URL; returns where it navigated and what it shows. */
function visit(pageUrl: string) {
  const els: Record<string, { textContent: string; href: string; hidden: boolean }> = {};
  for (const id of ['note', 'action', 'open']) els[id] = { textContent: '', href: '#', hidden: id === 'action' };
  const location = { hash: new URL(pageUrl).hash, href: pageUrl };
  vm.runInNewContext(script, { window: { location }, document: { getElementById: (id: string) => els[id] } });
  return { location, els };
}

function cardLink(chatUrl: string): string {
  const ctx = vm.createContext({ window: {} });
  vm.runInContext(CARD_RENDER_JS, ctx);
  return vm.runInContext(`(window.SB || SB).chatWebLink(${JSON.stringify(chatUrl)})`, ctx) as string;
}

describe('site/open page', () => {
  it('opens the chat a card links to, without putting the id in the request', () => {
    const link = cardLink('sideboard://chat/44dd1e1a-d308_X');
    const url = new URL(link);
    expect(`${url.pathname}${url.search}`).toBe('/open/');
    const { location, els } = visit(link);
    expect(location.href).toBe('sideboard://chat/44dd1e1a-d308_X');
    expect(els.open!.href).toBe('sideboard://chat/44dd1e1a-d308_X');
    expect(els.action!.hidden).toBe(false);
  });

  it('goes nowhere for anything that is not a plain chat id', () => {
    for (const hash of ['', '#chat/', '#chat/a/../b', '#file/secret.txt', '#javascript:alert(1)', '#chat/a%20b']) {
      const page = `https://www.sideboard.build/open/${hash}`;
      const { location, els } = visit(page);
      expect(location.href).toBe(page);
      expect(els.action!.hidden).toBe(true);
    }
    expect(cardLink('sideboard://file/secret.txt')).toBe('');
  });

  it('loads no script that could read the chat id', () => {
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).not.toMatch(/<iframe|googletagmanager|gtag|posthog/i);
  });
});
