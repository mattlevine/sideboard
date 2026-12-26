/**
 * Electron main for navigation-guard.electron.test.ts: a hidden window with the
 * app's CSP, a preload bridge, the real guard and the real mermaid settings.
 * A local server plays the attacker. `guard: false` is the control run.
 */
import { app, BrowserWindow, session } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { installNavigationGuard } = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

app.setPath('userData', join(dir, 'user-data'));
app.dock?.hide();
app.on('window-all-closed', () => {});

const opened = [];
const appUrl = pathToFileURL(join(dir, 'index.html')).href;
if (job.guard) installNavigationGuard(app, { appUrl, openExternal: (url) => opened.push(url) });

async function run() {
  // As the app does: Chromium never launches another program by itself.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>attacker</title><p>attacker page</p>');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const attacker = `http://127.0.0.1:${server.address().port}`;

  const results = { attacker, appUrl, clicks: {}, diagrams: {} };
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: join(dir, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  const page = () => win.webContents;
  const js = (code) => page().executeJavaScript(code, true);

  async function fresh() {
    await win.loadURL(appUrl);
    await js(`window.mermaid.initialize(${JSON.stringify(job.config)})`);
  }
  async function render(chart) {
    const source = JSON.stringify(chart.replaceAll('ATTACKER', attacker));
    return js(`(async () => {
      const id = 'd' + Math.random().toString(36).slice(2);
      const { svg } = await window.mermaid.render(id, ${source});
      document.getElementById('root').innerHTML = svg;
      return svg;
    })()`);
  }
  async function outcome() {
    await sleep(job.guard ? 300 : 1500);
    return {
      url: page().getURL(),
      bridge: await js('typeof window.sideboard'),
      opened: opened.splice(0),
      windows: BrowserWindow.getAllWindows().length,
    };
  }

  for (const [name, attempt] of Object.entries(job.clicks)) {
    await fresh();
    let found = true;
    if (attempt.chart) {
      await render(attempt.chart);
      found = await js(`(() => {
        const link = document.querySelector('#root a');
        if (!link) return false;
        const target = link.querySelector('rect, span, text') || link;
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      })()`);
    } else {
      await js(attempt.script.replaceAll('ATTACKER', attacker)).catch(() => {});
    }
    results.clicks[name] = { found, ...(await outcome()) };
  }

  await fresh();
  for (const [name, chart] of Object.entries(job.diagrams)) {
    try {
      results.diagrams[name] = { svg: await render(chart) };
    } catch (err) {
      results.diagrams[name] = { error: String(err?.message ?? err) };
    }
  }

  server.close();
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
