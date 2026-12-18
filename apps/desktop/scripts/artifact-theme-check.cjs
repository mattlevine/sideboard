/**
 * Real-Chromium check that artifact pages follow Sideboard's theme.
 *
 * Loads artifact documents in an iframe (as the side column does), with the
 * theme layer from core `util/artifact-theme.ts` (compiled from source, so a
 * stale `dist` cannot hide a change), under Electron `nativeTheme.themeSource`
 * light and dark (what Settings → Appearance sets), whatever macOS is set to.
 * Reads computed colors in the frame and fails on a wrong theme, text below
 * WCAG AA on the background it sits on, a page whose own background was
 * replaced, a clipped SVG, or a theme switch that reloaded the page.
 *
 *   node apps/desktop/scripts/artifact-theme-check.cjs
 *
 * Plain `node` (or an Electron with ELECTRON_RUN_AS_NODE set, as in agent
 * shells) relaunches itself under Electron with that variable removed. Not in
 * CI: CI runs on Linux without Electron. Run it when changing
 * packages/core/src/util/artifact-theme.ts or the artifact pane's frame.
 */
const path = require('node:path');
const fs = require('node:fs');

if (!process.versions.electron || process.env.ELECTRON_RUN_AS_NODE) {
  // Under Node, `require('electron')` is the path to the Electron binary.
  const electronBin = require('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = require('node:child_process').spawnSync(electronBin, [__filename], { stdio: 'inherit', env });
  if (run.error) console.error(run.error);
  process.exit(run.status ?? 1);
}

const { app, BrowserWindow, nativeTheme, protocol } = require('electron');

const SCHEME = 'sbtheme';
const DEADLINE_MS = 90_000;

function loadArtifactTheme() {
  const ts = require('typescript');
  const file = path.join(__dirname, '../../../packages/core/src/util/artifact-theme.ts');
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, require);
  return mod.exports;
}
const { injectArtifactTheme, artifactSvgPage } = loadArtifactTheme();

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
  // Review #650 finding 1: the text sits on the body's background, not the root's.
  bodyOverRoot: `<!DOCTYPE html><html><head><style>html{background:white}body{background:#121212;margin:0;min-height:100vh}</style></head><body><p>Dark body on a white root, no text color.</p></body></html>`,
  // Finding 2: explicit black is a set color, not the browser default.
  blackText: `<!DOCTYPE html><html><head><style>body{color:#000}</style></head><body><p>Explicit black text, no background.</p></body></html>`,
  // Finding 3: light-dark() with no color-scheme of its own follows the theme, both ways.
  lightDark: `<!DOCTYPE html><html><head><style>body{background:light-dark(#ffffff,#101010);color:light-dark(#111111,#eeeeee)}</style></head><body><p>light-dark() colors.</p></body></html>`,
  // Final review finding 1: a fragment (quirks mode) with a plain table; cells must not keep a sentinel.
  quirksTable: '<table border="1"><tr><th>Check</th><th>Result</th></tr><tr><td>relay</td><td>pass</td></tr></table>',
  // Finding 2: transitions on html/body must not be measured mid-way (bg only, no text color).
  transition: `<!DOCTYPE html><html><head><style>
:root{--bg:#fafafa}@media (prefers-color-scheme: dark){:root{--bg:#0b0b0f}}
html,body{transition:background-color 1s linear,color 1s linear}body{background:var(--bg)}
</style></head><body><p>Background transitions, no text color.</p></body></html>`,
  // Finding 3: an 8% black tint over a white root is light, not black.
  translucent: `<!DOCTYPE html><html><head><style>html{background:#fff}body{background:rgba(0,0,0,.08);margin:0;min-height:100vh}</style></head><body><p>Translucent body tint.</p></body></html>`,
};

/** [page][theme] → the background the text must sit on: exact rgb, or a predicate. */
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
  bodyOverRoot: { dark: [18, 18, 18], light: [18, 18, 18] },
  blackText: { dark: LIGHT, light: LIGHT },
  lightDark: { dark: [16, 16, 16], light: [255, 255, 255] },
  quirksTable: { dark: [18, 18, 18], light: [255, 255, 255] },
  transition: { dark: DARK, light: LIGHT },
  translucent: { dark: [235, 235, 235], light: [235, 235, 235] },
};

// Finding 4: a fixed-size SVG with no viewBox scrolls; one with a viewBox scales to fit.
const SVG_PAGES = {
  svgFixed: artifactSvgPage(
    '<svg width="900" height="80" stroke="currentColor" fill="none"><rect x="2" y="2" width="896" height="76"/></svg>',
  ),
  svgViewBox: artifactSvgPage(
    '<svg width="900" height="80" viewBox="0 0 900 80" stroke="currentColor" fill="none"><rect x="2" y="2" width="896" height="76"/></svg>',
  ),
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
    const d = x.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255];
  }
  function over(top, under) {
    const a = top[3];
    return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1);
  }
  const root = document.documentElement, body = document.body;
  const hs = getComputedStyle(root), bs = getComputedStyle(body);
  // What the text sits on: body over root over Chromium's canvas for the used color-scheme.
  const scheme = hs.colorScheme;
  const darkCanvas = scheme.includes('dark') && (!scheme.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
  let bg = darkCanvas ? [18, 18, 18, 1] : [255, 255, 255, 1];
  for (const layer of [hs.backgroundColor, bs.backgroundColor].map(rgb)) if (layer[3] > 0) bg = over(layer, bg);
  const textEl = body.querySelector('p, h1, td') || body;
  const svg = body.querySelector('svg');
  // No sentinel (rgb(1, 2, 3) text, rgb(1, 2, 4) background) may be left on any element.
  const sentinel = [...document.querySelectorAll('*')].some((el) => {
    const cs = getComputedStyle(el);
    return cs.color === 'rgb(1, 2, 3)' || cs.backgroundColor === 'rgb(1, 2, 4)';
  });
  return {
    dataTheme: root.getAttribute('data-theme'),
    prefersDark: matchMedia('(prefers-color-scheme: dark)').matches,
    colorScheme: scheme,
    bg: bg.slice(0, 3).map(Math.round),
    text: rgb(getComputedStyle(textEl).color).slice(0, 3),
    sentinel,
    svgWidth: svg ? svg.getBoundingClientRect().width : null,
    scrolls: document.scrollingElement.scrollWidth > document.scrollingElement.clientWidth,
    viewport: document.scrollingElement.clientWidth,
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
  for (let i = 0; i < 100; i++) {
    const frame = win.webContents.mainFrame.frames[0];
    if (frame && (await frame.executeJavaScript('document.readyState').catch(() => '')) === 'complete') {
      await wait(50);
      return win;
    }
    await wait(20);
  }
  win.destroy();
  throw new Error(`${name}: the artifact frame never finished loading`);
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
  if (r.sentinel) errors.push('a sentinel color is left on screen');
  return { errors, ratio };
}

function judgeSvg(name, r) {
  const errors = [];
  if (name === 'svgFixed') {
    if (Math.round(r.svgWidth) !== 900) errors.push(`svg drawn ${r.svgWidth}px wide, want 900 (clipped or squeezed)`);
    if (!r.scrolls) errors.push('a 900px svg does not scroll in a narrow pane');
  } else if (r.svgWidth > r.viewport) {
    errors.push(`a viewBox svg is ${r.svgWidth}px in a ${r.viewport}px pane (should scale down)`);
  }
  return errors;
}

async function main() {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    const name = url.pathname.replace(/^\//, '');
    const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    const page = PAGES[name] ?? SVG_PAGES[name];
    const body = url.hostname === 'host' ? host(name) : injectArtifactTheme(page, theme, { follow: true });
    return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  });

  const lines = [`macOS appearance: ${nativeTheme.shouldUseDarkColors ? 'Dark' : 'Light'} (before themeSource)`];
  let failures = 0;
  const report = (errors, line) => {
    failures += errors.length;
    lines.push(`${errors.length ? 'FAIL' : 'ok  '} ${line}${errors.length ? ` — ${errors.join('; ')}` : ''}`);
  };

  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    for (const name of Object.keys(PAGES)) {
      const win = await open(name);
      const r = await probe(win);
      const { errors, ratio } = judge(name, theme, r);
      report(
        errors,
        `app ${theme.padEnd(5)} ${name.padEnd(12)} bg rgb(${r.bg}) text rgb(${r.text}) ${ratio.toFixed(1)}:1 scheme=${r.colorScheme}`,
      );
      win.destroy();
    }
    for (const name of Object.keys(SVG_PAGES)) {
      const win = await open(name);
      const r = await probe(win);
      report(judgeSvg(name, r), `app ${theme.padEnd(5)} ${name.padEnd(12)} svg ${Math.round(r.svgWidth)}px in ${r.viewport}px, scrolls=${r.scrolls}`);
      win.destroy();
    }
  }

  // Live switch both ways, same document (no reload).
  for (const [from, to] of [['light', 'dark'], ['dark', 'light']]) {
    for (const name of ['aware', 'plain', 'mediaOnly', 'lightDark', 'blackText', 'quirksTable', 'transition', 'translucent']) {
      nativeTheme.themeSource = from;
      const win = await open(name);
      const before = await probe(win);
      nativeTheme.themeSource = to;
      // Well inside the transition page's 1s transition.
      await wait(300);
      const after = await probe(win);
      const { errors } = judge(name, to, after);
      if (after.loadedAt !== before.loadedAt) errors.push('the frame reloaded');
      if (before.dataTheme !== from) errors.push(`started as ${before.dataTheme}`);
      report(
        errors,
        `live ${from}→${to} ${name.padEnd(12)} bg rgb(${before.bg}) → rgb(${after.bg}), data-theme ${before.dataTheme} → ${after.dataTheme}, same document`,
      );
      win.destroy();
    }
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
setTimeout(() => {
  console.error(`artifact-theme-check: no result after ${DEADLINE_MS / 1000}s`);
  app.exit(2);
}, DEADLINE_MS).unref();
app.whenReady().then(main).catch((err) => {
  console.error('artifact-theme-check failed before finishing:', err);
  app.exit(1);
});
