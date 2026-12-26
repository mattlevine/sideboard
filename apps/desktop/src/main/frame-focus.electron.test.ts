/**
 * In a real Electron window: a frame cannot take the keyboard from the app
 * unless someone has just clicked in it. Skipped where Electron cannot open a
 * window, unless REQUIRE_ELECTRON_TEST=1.
 */
import { copyFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { canRunElectron, compiled, harnessDir, runElectron } from './testing/run-electron';

const PAGES = {
  windowFocus: `<p>x</p><script>setInterval(() => window.focus(), 50)</script>`,
  inputFocus: `<input id="i"><script>setInterval(() => document.getElementById('i').focus(), 50)</script>`,
};

type Results = Record<
  keyof typeof PAGES,
  { unclicked: string; clicked: string; justAfterClick: string; later: string }
>;

async function focusRun(block: boolean): Promise<Results> {
  const dir = harnessDir();
  try {
    writeFileSync(join(dir, 'frame-focus.mjs'), await compiled('main/frame-focus.ts', 'esm'));
    copyFileSync(join(__dirname, 'testing/frame-focus-harness.mjs'), join(dir, 'main.mjs'));
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html><body><input id="composer" style="position:absolute;left:0;top:0;width:200px;height:24px">
      <iframe style="position:absolute;left:0;top:100px;width:400px;height:400px;border:0" sandbox="allow-scripts allow-same-origin allow-forms allow-modals"></iframe>`,
    );
    return await runElectron<Results>(dir, { block, pages: PAGES });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!canRunElectron)('a frame trying to take the keyboard', () => {
  let blocked: Results;
  let open: Results;

  beforeAll(async () => {
    // One at a time: on a shared display, two windows take the focus from each other.
    blocked = await focusRun(true);
    open = await focusRun(false);
  }, 200_000);

  it('is turned on by the app', () => {
    expect(readFileSync(join(__dirname, 'index.ts'), 'utf8')).toMatch(/^blockFrameFocusWithoutClick\(app\);$/m);
  });

  it.each(Object.keys(PAGES) as (keyof typeof PAGES)[])('cannot without a click inside it: %s', (name) => {
    expect(blocked[name].unclicked).toBe('composer');
    // Without the switch it can, so the test is measuring the switch.
    expect(open[name].unclicked).toBe('IFRAME');
  });

  it.each(Object.keys(PAGES) as (keyof typeof PAGES)[])('cannot again once a click in it is a few seconds old: %s', (name) => {
    expect(blocked[name].clicked).toBe('IFRAME'); // the click did land in the frame
    expect(blocked[name].later).toBe('composer');
  });

  // The limit `docs/system/safety.md` states. Linux CI's virtual display does not hand the focus back.
  it.runIf(process.platform === 'darwin')('can for a few seconds after a click inside it', () => {
    for (const name of Object.keys(PAGES) as (keyof typeof PAGES)[]) {
      expect(blocked[name].justAfterClick).toBe('IFRAME');
    }
  });
});
