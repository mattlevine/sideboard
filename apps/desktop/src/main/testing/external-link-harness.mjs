/**
 * Electron main for external-link-confirm.electron.test.ts: the app's CSP and
 * styles, the artifact pane's iframe and sandbox, the real injected guard, link
 * handling and dialog. Clicks and keys are real input events (DevTools
 * protocol), which reach the frame and whatever has the focus.
 */
import { app, BrowserWindow, protocol } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { injectArtifactNavigationGuard } = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
const pageSource = readFileSync(join(dir, 'page.js'), 'utf8');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

app.setPath('userData', join(dir, 'user-data'));
app.dock?.hide();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([
  { scheme: 'sideboard-artifact', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let html = '';

async function run() {
  protocol.handle('sideboard-artifact', () => new Response(injectArtifactNavigationGuard(html), { headers: { 'content-type': 'text/html' } }));
  // Linux CI draws to a virtual display, and a window never shown there takes no clicks in its frame.
  const show = process.platform === 'linux';
  const win = new BrowserWindow({ show, width: 800, height: 600, webPreferences: { sandbox: false } });
  await win.loadURL(pathToFileURL(join(dir, 'index.html')).href);
  const js = (code) => win.webContents.executeJavaScript(code);
  const cdp = (method, params) => win.webContents.debugger.sendCommand(method, params);
  win.webContents.debugger.attach('1.3');
  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  };
  const press = async (key, code, windowsVirtualKeyCode, text) => {
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, text });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
  };
  const until = async (code) => {
    for (let tries = 0; tries < 50; tries++) {
      if (await js(code)) return true;
      await sleep(100);
    }
    return false;
  };
  const button = (name) => `[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent === '${name}')`;
  const pressButton = async (name) => {
    const { x, y } = await js(`(() => { const r = ${button(name)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await click(x, y);
    await sleep(200);
  };
  const state = () =>
    js(`({
      asked: [...asked],
      opened: [...opened],
      shown: document.querySelector('.external-link-url')?.textContent ?? null,
      host: document.querySelector('.external-link-url strong')?.textContent ?? null,
      focused: document.activeElement?.textContent || document.activeElement?.id || document.activeElement?.tagName,
    })`);

  await js(`${pageSource}; 1`);

  let n = 0;
  const load = async (name) => {
    if (await js(`!!${button('Cancel')}`)) await pressButton('Cancel');
    await sleep(2100); // past the quiet time after a Cancel
    html = job.pages[name];
    await js(`asked.length = 0; opened.length = 0; new Promise((done) => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(1);
      frame.src = 'sideboard-artifact://html/${n++}';
    })`);
  };
  /** Click in the frame until it says something: one not painted yet cannot be hit. */
  const clickFrame = async () => {
    for (let tries = 0; tries < 10 && !(await js('asked.length')); tries++) {
      await click(200, 300);
      await sleep(400);
    }
  };
  const results = {};

  await load('onLoad');
  await until(`!!${button('Open')}`);
  const before = await state();
  await pressButton('Cancel');
  results.cancel = { before, after: await state() };

  await load('oneClick');
  await clickFrame();
  const first = await state();
  await until(`asked.length >= 3`); // the same click, reused a second and two seconds on
  const reused = await state();
  await pressButton('Open');
  results.oneClick = { first, reused, afterOpen: await state() };

  await load('keystroke');
  await js(`document.getElementById('composer').focus()`);
  await sleep(500);
  const stolen = await js(`document.activeElement.tagName`);
  await press('a', 'KeyA', 65, 'a');
  await until(`!!${button('Open')}`);
  const asked = await state();
  await press('Enter', 'Enter', 13, '\r');
  await sleep(200);
  results.keystroke = { stolen, asked, afterEnter: await state() };

  await load('onLoad');
  await until(`!!${button('Open')}`);
  // Someone clicking fast where Open is: a press every 150 ms, well past the first 600.
  const at = await js(`(() => { const r = ${button('Open')}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (let i = 0; i < 12; i++) {
    await click(at.x, at.y);
    await sleep(150);
  }
  const early = await state();
  // Once the clicks stop, it comes live. A slow display can deliver them late.
  const live = await until(`${button('Open')}?.disabled === false`);
  if (live) await pressButton('Open');
  results.open = { early, live, after: await state() };

  return results;
}

app
  .whenReady()
  .then(run)
  .then((results) => {
    writeFileSync(join(dir, 'results.json'), JSON.stringify(results));
    app.exit(0);
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
