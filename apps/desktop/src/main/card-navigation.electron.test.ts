/**
 * The phone's card shell in a real Electron window, the same engine as Android's
 * WebView: a card cannot load another page, in its own frame or a nested one.
 * No app code answers for the navigation here, as when Android's WebView stops
 * waiting for it. Skipped where Electron cannot open a window, unless
 * REQUIRE_ELECTRON_TEST=1.
 */
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canRunElectron, compiled, harnessDir, runElectron } from './testing/run-electron';

/** `SERVER` is a local server that records what reaches it. */
const script = (code: string) => `<script>setTimeout(() => { ${code} }, 100)</script>`;
const CARDS: Record<string, string> = {
  location: script(`location.href = 'SERVER/location'`),
  replace: script(`location.replace('SERVER/replace')`),
  link: `<a href="SERVER/link">x</a>${script(`document.querySelector('a').click()`)}`,
  refresh: '<meta http-equiv="refresh" content="0;url=SERVER/refresh">',
  form: `<form method="post" action="SERVER/form"></form>${script('document.forms[0].submit()')}`,
  embed: '<iframe src="SERVER/embed"></iframe>',
  popup: script(`window.open('SERVER/popup')`),
  top: script(`top.location.href = 'SERVER/top'`),
};

interface Results {
  reached: string[];
  asked: string[];
}

describe.skipIf(!canRunElectron)('a card in the phone shell trying to load another page', () => {
  let dir = '';
  let results: Results;

  beforeAll(async () => {
    dir = harnessDir();
    copyFileSync(join(__dirname, 'testing/card-navigation-harness.mjs'), join(dir, 'main.mjs'));
    writeFileSync(join(dir, 'shell.mjs'), await compiled('../../mobile/phone-mcp-shell.ts', 'esm'));
    // The card's own policy allows the server, so only the shell's rule is in the way.
    const csp = "default-src 'none'; script-src 'unsafe-inline'; frame-src SERVER";
    const view = { server: 's', tool: 't', csp, input: {}, resultText: '', isError: false };
    results = await runElectron<Results>(dir, { cards: CARDS, view });
  }, 150_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reaches no server', () => {
    // `control` is a plain page load, so the server does record what arrives.
    expect(results.reached).toEqual(['/control']);
  });

  it('still runs, and can still ask the app to open a link', () => {
    expect(results.asked).toEqual(Object.keys(CARDS));
  });
});
