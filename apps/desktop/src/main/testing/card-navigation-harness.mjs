/** Electron main for card-navigation.electron.test.ts: each card in the phone's shell page. */
import { app, BrowserWindow } from 'electron';
import { createServer } from 'node:http';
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

const reached = new Set();
const server = createServer((req, res) => {
  if (req.url !== '/favicon.ico') reached.add(req.url);
  res.setHeader('content-type', 'text/html');
  res.end('<p>elsewhere</p>');
});

/** Loads one card and returns its name if its link request reached the app. */
async function run(name, html, origin) {
  const aimed = (text) => text.replaceAll('SERVER', origin);
  // Asks the app first, so a card that never ran cannot pass.
  const ask = `<script>parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/open-link', params: { url: 'https://example.com/${name}' } }, '*')</script>`;
  const view = { ...job.view, csp: aimed(job.view.csp), html: ask + aimed(html) };
  writeFileSync(join(dir, `${name}.html`), phoneMcpShellHtml(view, 'card-key'));
  const win = new BrowserWindow({ show: false, width: 400, height: 600 });
  await win.loadURL(pathToFileURL(join(dir, `${name}.html`)).href);
  const js = (code) => win.webContents.executeJavaScript(code);
  // The card's own request can come before this, so it is asked again.
  await js(`window.got = []; window.ReactNativeWebView = { postMessage: (raw) => got.push(JSON.parse(raw)) };
    document.getElementById('app').srcdoc = document.getElementById('app').srcdoc; 1`);
  await sleep(1200);
  const asked = await js(`got.some((m) => m.kind === 'link' && m.url === 'https://example.com/${name}')`).catch(() => false);
  win.destroy();
  return asked ? [name] : [];
}

app
  .whenReady()
  .then(async () => {
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const control = new BrowserWindow({ show: false });
    await control.loadURL(`${origin}/control`);
    control.destroy();
    const asked = [];
    for (const [name, html] of Object.entries(job.cards)) asked.push(...(await run(name, html, origin)));
    writeFileSync(join(dir, 'results.json'), JSON.stringify({ reached: [...reached], asked }));
    app.exit(0);
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
