/**
 * Electron main for card-message.electron.test.ts, with the app's focus switch
 * on: a card frame beside an app input (the Mac), and the phone's shell page.
 */
import { app, BrowserWindow, protocol } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = app.getAppPath();
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8'));
const { blockFrameFocusWithoutClick } = await import(pathToFileURL(join(dir, 'frame-focus.mjs')).href);
blockFrameFocusWithoutClick(app);
const { phoneMcpShellHtml } = await import(pathToFileURL(join(dir, 'shell.mjs')).href);
writeFileSync(join(dir, 'shell.html'), phoneMcpShellHtml(job.view, 'card-key'));
const pageSource = readFileSync(join(dir, 'page.js'), 'utf8');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

app.setPath('userData', join(dir, 'user-data'));
app.dock?.hide();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{ scheme: 'sideboard-artifact', privileges: { standard: true, secure: true } }]);

let html = '';

async function open(file) {
  const show = process.platform === 'linux';
  const win = new BrowserWindow({ show, width: 800, height: 600, webPreferences: { sandbox: false } });
  await win.loadURL(pathToFileURL(join(dir, file)).href);
  if (show) win.focus();
  const js = (code) => win.webContents.executeJavaScript(code);
  win.webContents.debugger.attach('1.3');
  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
  };
  /** Click until the page has `count` of what `code` lists: a frame not painted yet cannot be hit. */
  const clickUntil = async (x, y, code, count) => {
    for (let tries = 0; tries < 10 && (await js(`${code}.length`)) < count; tries++) {
      await click(x, y);
      await sleep(400);
    }
  };
  return { win, js, click, clickUntil };
}

async function mac() {
  protocol.handle('sideboard-artifact', () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  const { win, js, click, clickUntil } = await open('index.html');
  await js(`${pageSource}; 1`);
  const state = () =>
    js(`({ asked: [...asked], sent: [...sent], shown: document.querySelector('.frame-confirm-message')?.textContent ?? null })`);
  const load = async (name) => {
    html = job.cards[name];
    await js(`asked.length = 0; new Promise((done) => {
      const frame = document.querySelector('iframe');
      frame.onload = () => done(1);
      frame.src = 'sideboard-artifact://card/${name}';
    })`);
  };

  await load('onItsOwn');
  await click(50, 12); // the person is busy in the app, so its page is activated
  await sleep(1500);
  const onItsOwn = await state();

  await load('onClick');
  await clickUntil(200, 300, 'asked', 1);
  const asked = await state();
  await sleep(900);
  const { x, y } = await js(`(() => { const r = [...document.querySelectorAll('[role=dialog] button')].at(-1).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await click(x, y);
  await sleep(300);
  const sent = await state();

  await load('long');
  await clickUntil(200, 300, 'asked', 1);
  await sleep(900);
  const send = `[...document.querySelectorAll('[role=dialog] button')].at(-1).disabled`;
  const before = await js(send);
  await js(`const box = document.querySelector('.frame-confirm-message'); box.scrollTop = box.scrollHeight; 1`);
  await sleep(300);
  const long = { before, after: await js(send) };
  const results = { onItsOwn, asked, sent, long };
  win.destroy();
  return results;
}

async function phone() {
  const { win, js, clickUntil } = await open('shell.html');
  await js(`window.got = []; window.ReactNativeWebView = { postMessage: (raw) => got.push(JSON.parse(raw)) }; 1`);
  await sleep(2500); // the card asks on its own after 1 s
  await clickUntil(200, 300, 'got', 2);
  const got = await js('got');
  win.destroy();
  return got;
}

app
  .whenReady()
  .then(async () => ({ mac: await mac(), phone: await phone() }))
  .then((results) => {
    writeFileSync(join(dir, 'results.json'), JSON.stringify(results));
    app.exit(0);
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
