/** Electron main for card-csp.electron.test.ts: each card in the phone's shell page. */
import { app, BrowserWindow } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { phoneMcpShellHtml } = await import(pathToFileURL(join(dir, 'shell.mjs')).href);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

app.setPath('userData', join(dir, 'user-data'));
app.dock?.hide();
app.on('window-all-closed', () => {});

/** What the card sends as a link to open: its report. */
async function report(name, html) {
  writeFileSync(join(dir, `${name}.html`), phoneMcpShellHtml({ ...job.view, html }, 'card-key'));
  const win = new BrowserWindow({ show: false, width: 400, height: 600 });
  await win.loadURL(pathToFileURL(join(dir, `${name}.html`)).href);
  const js = (code) => win.webContents.executeJavaScript(code);
  // Well before the card reports, 500 ms after it loads.
  await js(`window.got = []; window.ReactNativeWebView = { postMessage: (raw) => got.push(JSON.parse(raw)) }; 1`);
  let got;
  for (let tries = 0; tries < 50 && !(got = await js(`got.find((m) => m.kind === 'link')`)); tries++) await sleep(100);
  win.destroy();
  return got?.url ?? 'no report';
}

app
  .whenReady()
  .then(async () => {
    const results = {};
    for (const [name, html] of Object.entries(job.cards)) results[name] = await report(name, html);
    writeFileSync(join(dir, 'results.json'), JSON.stringify(results));
    app.exit(0);
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
