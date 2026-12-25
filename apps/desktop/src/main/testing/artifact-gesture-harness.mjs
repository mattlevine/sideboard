/**
 * Electron main for artifact-link-gesture.electron.test.ts: the app's CSP, the
 * artifact pane's iframe and sandbox, the real injected guard and link gate.
 * Clicks are real input events (DevTools protocol), which reach the frame.
 */
import { app, BrowserWindow, protocol } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { injectArtifactNavigationGuard } = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
const gateSource = readFileSync(join(dir, 'gate.js'), 'utf8');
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
  win.webContents.debugger.attach('1.3');
  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  };

  await js(`${gateSource}
    window.asked = []; window.opened = [];
    const frame = document.querySelector('iframe');
    const honour = gate.artifactLinkGate();
    addEventListener('message', (event) => {
      if (event.data?.type !== 'sideboard-artifact-open-external') return;
      asked.push(event.data.url);
      const url = honour(event, event.data.url, [frame]);
      if (url) opened.push(url);
    }); 1`);

  const results = {};
  let n = 0;
  for (const [name, attempt] of Object.entries(job.attempts)) {
    await sleep(1100); // past the gate's gap between two links
    // A click in the app just before, as when someone opens the artifact from the chat.
    await click(20, 20);
    html = attempt.html;
    await js(`asked.length = 0; opened.length = 0; new Promise((done) => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(1);
      frame.src = 'sideboard-artifact://html/${n++}';
    })`);
    await sleep(200);
    if (attempt.click) {
      // A frame that has not painted yet cannot be hit. Click again only while it has said nothing.
      for (let tries = 0; tries < 10 && !(await js('asked.length')); tries++) {
        await click(200, 300);
        await sleep(400);
      }
    }
    await sleep(300);
    results[name] = await js('({ asked: [...asked], opened: [...opened] })');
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
