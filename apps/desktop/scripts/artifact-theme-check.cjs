/**
 * Real-Chromium check that artifact pages follow Sideboard's theme.
 *
 * Loads artifact documents in an iframe (as the side column does), with the
 * theme layer from core `artifact-theme.ts`, under Electron
 * `nativeTheme.themeSource` light and dark (what Settings → Appearance sets),
 * whatever macOS is set to. Reads computed colors in the frame and fails on a
 * wrong theme, text below WCAG AA on its background, a page whose own
 * background was replaced, or a theme switch that reloaded the page.
 *
 *   pnpm --filter @sideboard-ai/core build
 *   cd apps/desktop && env -u ELECTRON_RUN_AS_NODE npx electron scripts/artifact-theme-check.cjs
 *
 * Not in CI: CI runs on Linux without Electron. Run it when changing
 * packages/core/src/util/artifact-theme.ts or the artifact pane's frame.
 */
const path = require('node:path');
const { app, BrowserWindow, nativeTheme, protocol } = require('electron');
const { injectArtifactTheme } = require(path.join(__dirname, '../../../packages/core/dist/index.cjs'));

const SCHEME = 'sbtheme';

const PAGES = {
  // Follows the authoring guidance: variables, dark values under the media query and [data-theme].
  aware: `<!DOCTYPE html><html><head><style>
:root{--bg:#f7f7f2;--fg:#202124;color-scheme:light dark}
@media (prefers-color-scheme: dark){:root{--bg:#0f1720;--fg:#e6edf3}}
[data-theme="dark"]{--bg:#0f1720;--fg:#e6edf3}
body{background:var(--bg);color:var(--fg)}
</style></head><body><h1>Aware</h1><p>Theme-aware artifact.</p></body></html>`,
  // Only the media query: proves prefers-color-scheme in the frame is the app's theme.
  mediaOnly: `<!DOCTYPE html><html><head><style>
body{background:#fafafa;color:#111}
@media (prefers-color-scheme: dark){body{background:#0b0b0f;color:#f2f2f2}}
</style></head><body><p>Media query only.</p></body></html>`,
  plain: '<h1>Plain</h1><p>No styles at all.</p><ul><li>one</li><li>two</li></ul>',
  ownLight: `<!DOCTYPE html><html><head><style>body{background:#fff3c4;font-family:sans-serif}</style></head><body><p>Own light background, no text color.</p></body></html>`,
  ownDark: `<!DOCTYPE html><html><head><style>body{background:#1b2a1b}</style></head><body><p>Own dark background, no text color.</p></body></html>`,
  htmlBg: `<!DOCTYPE html><html><head><style>html{background:#203040;color:#fff}</style></head><body><p>Background on html.</p></body></html>`,
  textOnly: `<!DOCTYPE html><html><head><style>body{color:#333}</style></head><body><p>Dark text, no background.</p></body></html>`,
};

/** [theme, page] → what the frame must show. `bg` is the expected effective background, or a predicate. */
const DARK = (rgb) => lum(rgb) < 0.2;
const LIGHT = (rgb) => lum(rgb) > 0.8;
const EXPECT = {
  aware: { dark: DARK, light: LIGHT },
  mediaOnly: { dark: DARK, light: LIGHT },
  plain: { dark: [18, 18, 18], light: [255, 255, 255] },
  ownLight: { dark: [255, 243, 196], light: [255, 243, 196] },
  ownDark: { dark: [27, 42, 27], light: [27, 42, 27] },
  htmlBg: { dark: [32, 48, 64], light: [32, 48, 64] },
  textOnly: { dark: LIGHT, light: LIGHT },
};

function host(name) {
  return `<!DOCTYPE html><html><head><style>
:root{color-scheme:dark;background:#121212}
@media (prefers-color-scheme: light){:root{color-scheme:light;background:#fff}}
body{margin:0}iframe{width:480px;height:320px;border:0;display:block}
</style></head><body><iframe id="f" src="${SCHEME}://page/${name}"></iframe></body></html>`;
}

function lin(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
function lum([r, g, b]) {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a, b) {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** Runs in the artifact frame: theme facts and the colors a reader sees. */
const PROBE = `(() => {
  function rgb(c) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 1;
    const x = cv.getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 1, 1);
    const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3]];
  }
  const root = document.documentElement, body = document.body;
  const hs = getComputedStyle(root), bs = getComputedStyle(body);
  const layers = [bs.backgroundColor, hs.backgroundColor].map(rgb).filter((p) => p[3] > 0);
  // No author or base background: Chromium's canvas for the root's used color-scheme.
  const scheme = hs.colorScheme;
  const darkCanvas = scheme.includes('dark') && (!scheme.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
  const bg = layers[0] || (darkCanvas ? [18, 18, 18, 255] : [255, 255, 255, 255]);
  const text = rgb(getComputedStyle(body.querySelector('p, h1') || body).color);
  return {
    dataTheme: root.getAttribute('data-theme'),
    prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
    colorScheme: hs.colorScheme,
    bg: bg.slice(0, 3),
    text: text.slice(0, 3),
    loadedAt: window.__loadedAt || (window.__loadedAt = performance.timeOrigin),
  };
})()`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function open(name) {
  const win = new BrowserWindow({
    show: false,
    width: 480,
    height: 320,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL(`${SCHEME}://host/${name}`);
  for (let i = 0; i < 50 && !win.webContents.mainFrame.frames[0]; i++) await wait(20);
  await wait(150);
  return win;
}

async function probe(win) {
  return win.webContents.mainFrame.frames[0].executeJavaScript(PROBE);
}

function judge(name, theme, r) {
  const errors = [];
  if (r.dataTheme !== theme) errors.push(`data-theme ${r.dataTheme}, want ${theme}`);
  if (r.prefersDark !== (theme === 'dark')) errors.push(`prefers-color-scheme dark=${r.prefersDark}`);
  const want = EXPECT[name][theme];
  const ok = typeof want === 'function' ? want(r.bg) : want.every((v, i) => Math.abs(v - r.bg[i]) <= 1);
  if (!ok) errors.push(`background rgb(${r.bg}) is wrong for ${theme}`);
  const ratio = contrast(r.bg, r.text);
  if (ratio < 4.5) errors.push(`text rgb(${r.text}) on rgb(${r.bg}) is ${ratio.toFixed(2)}:1`);
  return { errors, ratio };
}

async function main() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    const name = url.pathname.replace(/^\//, '');
    const body =
      url.hostname === 'host'
        ? host(name)
        : injectArtifactTheme(PAGES[name], nativeTheme.shouldUseDarkColors ? 'dark' : 'light', { follow: true });
    return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });

  const lines = [`macOS appearance: ${nativeTheme.shouldUseDarkColors ? 'Dark' : 'Light'} (before themeSource)`];
  let failures = 0;
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    for (const name of Object.keys(PAGES)) {
      const win = await open(name);
      const r = await probe(win);
      const { errors, ratio } = judge(name, theme, r);
      failures += errors.length;
      lines.push(
        `${errors.length ? 'FAIL' : 'ok  '} app ${theme.padEnd(5)} ${name.padEnd(9)} bg rgb(${r.bg}) text rgb(${r.text}) ${ratio.toFixed(1)}:1 scheme=${r.colorScheme}${errors.length ? ` — ${errors.join('; ')}` : ''}`,
      );
      win.destroy();
    }
  }

  // Live switch: open in Light, switch to Dark, same document (no reload).
  for (const name of ['aware', 'plain', 'mediaOnly']) {
    nativeTheme.themeSource = 'light';
    const win = await open(name);
    const before = await probe(win);
    nativeTheme.themeSource = 'dark';
    await wait(300);
    const after = await probe(win);
    const { errors } = judge(name, 'dark', after);
    if (after.loadedAt !== before.loadedAt) errors.push('the frame reloaded');
    if (before.dataTheme !== 'light') errors.push(`started as ${before.dataTheme}`);
    failures += errors.length;
    lines.push(
      `${errors.length ? 'FAIL' : 'ok  '} live light→dark ${name.padEnd(9)} bg rgb(${before.bg}) → rgb(${after.bg}), data-theme ${before.dataTheme} → ${after.dataTheme}, same document${errors.length ? ` — ${errors.join('; ')}` : ''}`,
    );
    win.destroy();
  }

  nativeTheme.themeSource = 'system';
  console.log(lines.join('\n'));
  console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
  app.exit(failures ? 1 : 0);
}

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.on('window-all-closed', () => {});
app.whenReady().then(main, (err) => {
  console.error(err);
  app.exit(1);
});
