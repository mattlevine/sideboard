/**
 * Electron main for frame-focus.electron.test.ts: an app input beside an
 * artifact-like frame that keeps trying to take the focus. `job.block` applies
 * the app's own switch.
 */
import { app, BrowserWindow, protocol } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { blockFrameFocusWithoutClick } = await import(pathToFileURL(join(dir, 'frame-focus.mjs')).href);
if (job.block) blockFrameFocusWithoutClick(app);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

app.setPath('userData', join(dir, 'user-data'));
app.dock?.hide();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{ scheme: 'sideboard-artifact', privileges: { standard: true, secure: true } }]);

let html = '';

async function run() {
  protocol.handle('sideboard-artifact', () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  const show = process.platform === 'linux';
  const win = new BrowserWindow({ show, width: 800, height: 600, webPreferences: { sandbox: false } });
  await win.loadURL(pathToFileURL(join(dir, 'index.html')).href);
  const js = (code) => win.webContents.executeJavaScript(code);
  win.webContents.debugger.attach('1.3');
  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  };
  /** Click the app's input, give the frame time to grab, and see who has the focus. */
  const backToApp = async () => {
    // A frame only takes the focus in a window that has it.
    if (show) win.focus();
    await click(50, 12);
    await sleep(400);
    return js(`document.activeElement.id || document.activeElement.tagName`);
  };

  const results = {};
  let n = 0;
  for (const [name, page] of Object.entries(job.pages)) {
    await sleep(5500); // past the few seconds a click in the last frame counts for
    html = page;
    if (show) win.focus();
    await js(`document.getElementById('composer').focus(); new Promise((done) => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(1);
      frame.src = 'sideboard-artifact://html/${n++}';
    })`);
    await sleep(500);
    const unclicked = await backToApp();
    // A frame that has not painted yet cannot be hit.
    for (let tries = 0; tries < 10 && (await js(`document.activeElement.tagName`)) !== 'IFRAME'; tries++) {
      await click(200, 300);
      await sleep(300);
    }
    const clicked = await js(`document.activeElement.tagName`);
    const justAfterClick = await backToApp();
    await sleep(5500);
    results[name] = { unclicked, clicked, justAfterClick, later: await backToApp() };
  }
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
