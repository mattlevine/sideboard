/**
 * In a real Electron window: an artifact opens a link only after a click inside
 * it. Skipped where Electron cannot open a window, unless REQUIRE_ELECTRON_TEST=1.
 */
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appCsp, canRunElectron, compiled, harnessDir, runElectron } from './testing/run-electron';

const URL_ = 'https://example.com/a';
const MSG = `{ type: 'sideboard-artifact-open-external', url: '${URL_}' }`;
/** Fills the frame, so a click in the middle of it lands. */
const fill = 'style="position:fixed;inset:0;display:block"';
const onLoad = (script: string) => `<a ${fill} href="${URL_}">x</a><script>onload = () => { ${script} }</script>`;

const WITHOUT_A_CLICK = {
  windowOpen: { html: onLoad(`window.open('${URL_}')`) },
  scriptedClick: { html: onLoad(`document.querySelector('a').click()`) },
  ownMessage: { html: onLoad(`parent.postMessage(${MSG}, '*')`) },
  askingForActivation: { html: onLoad(`parent.postMessage(${MSG}, { targetOrigin: '*', includeUserActivation: true })`) },
};

const WITH_A_CLICK = {
  link: { html: `<a ${fill} href="${URL_}">x</a>`, click: true, opens: URL_ },
  button: { html: `<button ${fill} onclick="window.open('${URL_}')">x</button>`, click: true, opens: URL_ },
  mail: { html: `<a ${fill} href="mailto:a@example.com">x</a>`, click: true, opens: 'mailto:a@example.com' },
  manyFromOneClick: {
    html: `<button ${fill} onclick="for (let i = 0; i < 5; i++) window.open('${URL_}')">x</button>`,
    click: true,
    opens: URL_,
  },
};

type Results = Record<string, { asked: string[]; opened: string[] }>;

describe.skipIf(!canRunElectron)('an artifact asking to open a link', () => {
  let dir = '';
  let results: Results;

  beforeAll(async () => {
    dir = harnessDir();
    writeFileSync(join(dir, 'guard.mjs'), await compiled('main/artifact-nav-guard.ts', 'esm'));
    writeFileSync(join(dir, 'gate.js'), await compiled('renderer/src/lib/artifact-open-link.ts', 'iife', 'gate'));
    copyFileSync(join(__dirname, 'testing/artifact-gesture-harness.mjs'), join(dir, 'main.mjs'));
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><html><head>${appCsp()}</head><body><iframe style="position:absolute;left:0;top:100px;width:400px;height:400px;border:0" sandbox="allow-scripts allow-same-origin allow-forms allow-modals"></iframe></body></html>`,
    );
    results = await runElectron<Results>(dir, { attempts: { ...WITHOUT_A_CLICK, ...WITH_A_CLICK } });
  }, 120_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(Object.keys(WITHOUT_A_CLICK))('is refused without a click: %s', (name) => {
    // `asked` shows the request reached the pane, so the refusal is what stopped it.
    expect(results[name]!.asked).toContain(URL_);
    expect(results[name]!.opened).toEqual([]);
  });

  it.each(Object.entries(WITH_A_CLICK))('opens once after a click inside: %s', (name, attempt) => {
    // `asked` in a failure tells a click that missed from a request that was refused.
    expect(results[name]).toEqual({ asked: expect.arrayContaining([attempt.opens]), opened: [attempt.opens] });
  });
});
