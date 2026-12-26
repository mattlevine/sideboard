/**
 * The phone's card shell in a real Electron window, the same engine as Android's
 * WebView: the card's content security policy holds however the card is written.
 * Skipped where Electron cannot open a window, unless REQUIRE_ELECTRON_TEST=1.
 */
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canRunElectron, compiled, harnessDir, runElectron } from './testing/run-electron';

/**
 * Asks for an image the policy does not allow, then reports whether it was
 * blocked, where the policy and the card's own style ended up.
 */
const PROBE = `<script>
  let blocked = false;
  document.addEventListener('securitypolicyviolation', (e) => {
    if (e.blockedURI.includes('blocked.example')) blocked = true;
  });
  new Image().src = 'https://blocked.example/p.png';
  setTimeout(() => {
    const at = (selector) => document.querySelector(selector)?.parentNode.tagName ?? 'none';
    const colour = getComputedStyle(document.body).color;
    parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/open-link',
      params: { url: [blocked ? 'blocked' : 'loaded', at('meta[http-equiv]'), colour].join('|') } }, '*');
  }, 500);
</script>`;

const BLACK = 'rgb(0, 0, 0)';
const RED = 'rgb(255, 0, 0)';
const RED_STYLE = '<style>body { color: red }</style>';

const CARDS: Record<string, string> = {
  whole: `<!doctype html><html><head><meta charset="utf-8">${RED_STYLE}</head><body>x${PROBE}</body></html>`,
  fragment: `<p>x</p>${PROBE}`,
  headerNoHead: `<header>Title</header>${PROBE}`,
  headInComment: `<!-- <head> --><p>x</p>${PROBE}`,
  headInScript: `<script>const s = '<head>';</script>${PROBE}`,
  bom: `\ufeff<!doctype html><html><head>${RED_STYLE}</head><body>${PROBE}</body></html>`,
  // Policies add up, so a card's own can only narrow what it may do.
  ownPolicy: `<html><head><meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline'; img-src *"></head><body>${PROBE}</body></html>`,
};

describe.skipIf(!canRunElectron)("the phone card shell's content security policy", () => {
  let dir = '';
  let results: Record<string, string>;

  beforeAll(async () => {
    dir = harnessDir();
    copyFileSync(join(__dirname, 'testing/card-csp-harness.mjs'), join(dir, 'main.mjs'));
    writeFileSync(join(dir, 'shell.mjs'), await compiled('../../mobile/phone-mcp-shell.ts', 'esm'));
    const view = { server: 's', tool: 't', csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'", input: {}, resultText: '', isError: false };
    results = await runElectron<Record<string, string>>(dir, { cards: CARDS, view });
  }, 150_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(Object.keys(CARDS))('applies to the card: %s', (name) => {
    const [fate, parent] = results[name]!.split('|');
    expect(fate).toBe('blocked');
    expect(parent).toBe('HEAD');
  });

  it("keeps the card's own head", () => {
    expect([results.whole, results.bom].map((r) => r!.split('|')[2])).toEqual([RED, RED]);
    expect(results.fragment!.split('|')[2]).toBe(BLACK);
  });
});
