/**
 * The guard and the mermaid settings in a real Electron window: a diagram link
 * cannot take the window (and its preload bridge) to another page.
 * Skipped where Electron cannot open a window, unless REQUIRE_ELECTRON_TEST=1.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { transformWithEsbuild } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mermaidConfig } from '../renderer/src/lib/mermaid-config';

const require = createRequire(import.meta.url);
const run = promisify(execFile);

const electronInstalled = existsSync(join(dirname(require.resolve('electron/package.json')), 'path.txt'));
const canRun =
  process.env.REQUIRE_ELECTRON_TEST === '1' ||
  (electronInstalled && (process.platform !== 'linux' || Boolean(process.env.DISPLAY)));

const flow = (body: string) => `flowchart TD\n  ${body}`;

const CLICKS = {
  clickHref: { chart: flow('A[Open the full report]\n  click A href "ATTACKER/report" _self') },
  anchorInLabel: { chart: flow(`A["<a href='ATTACKER/label' target='_self'>report</a>"]`) },
  clickHrefBlank: { chart: flow('A[Report]\n  click A href "ATTACKER/blank" _blank') },
  relativeFile: { chart: flow('A[Report]\n  click A href "other.html" _self') },
  aboutLink: { chart: flow('A[Report]\n  click A href "about:blank" _self') },
  aboutHref: { script: `location.href = 'about:blank'; 1` },
  aboutReplace: { script: `location.replace('about:blank?x#y'); 1` },
  aboutRefresh: {
    script: `document.head.insertAdjacentHTML('beforeend', '<meta http-equiv="refresh" content="0;url=about:blank">'); 1`,
  },
  aboutForm: {
    script: `document.getElementById('root').innerHTML = '<form action="about:blank"></form>';
      document.querySelector('#root form').submit(); 1`,
  },
  windowOpen: { script: `window.open('ATTACKER/open'); 1` },
  form: {
    script: `document.getElementById('root').innerHTML = '<form action="ATTACKER/form"><button>Go</button></form>';
      document.querySelector('#root button').click(); 1`,
  },
};

const DIAGRAMS = {
  htmlLabel: flow('A["<b>bold</b><br/>two (lines)"] --> B{Ready?}'),
  sequence: 'sequenceDiagram\n  Alice->>Bob: Hello<br/>there\n  Bob-->>Alice: Hi',
  classes: 'classDiagram\n  class Animal {\n    +String name\n    +eat() void\n  }',
  state: 'stateDiagram-v2\n  [*] --> Idle\n  Idle --> [*]',
  er: 'erDiagram\n  CUSTOMER ||--o{ ORDER : places',
  gantt: 'gantt\n  title Plan\n  section A\n  Task :a1, 2026-01-01, 3d',
  git: 'gitGraph\n  commit\n  branch dev\n  commit',
  pie: 'pie title Pets\n  "Dogs" : 3\n  "Cats" : 2',
  mindmap: 'mindmap\n  root((Sideboard))\n    Desktop\n    Phone',
  callback: flow('A[Run]\n  click A call alert()'),
  initOverride: `%%{init: {"securityLevel": "loose", "dompurifyConfig": {"ADD_TAGS": ["meta"], "ADD_ATTR": ["http-equiv", "content"]}}}%%\n${flow(
    `A["<meta http-equiv='refresh' content='0;url=ATTACKER/meta'>x"]`,
  )}`,
};

type Click = { found: boolean; url: string; bridge: string; opened: string[]; windows: number };
type Results = {
  attacker: string;
  appUrl: string;
  clicks: Record<string, Click>;
  diagrams: Record<string, { svg?: string; error?: string }>;
};

const dirs: string[] = [];

async function launch(guard: boolean, clicks: object, diagrams: object): Promise<Results> {
  const dir = mkdtempSync(join(tmpdir(), 'sb-nav-'));
  dirs.push(dir);
  const source = readFileSync(join(__dirname, 'navigation-guard.ts'), 'utf8');
  const { code } = await transformWithEsbuild(source, 'navigation-guard.ts', { loader: 'ts', format: 'esm' });
  writeFileSync(join(dir, 'guard.mjs'), code);
  copyFileSync(join(__dirname, 'testing/navigation-harness.mjs'), join(dir, 'main.mjs'));
  copyFileSync(require.resolve('mermaid/dist/mermaid.min.js'), join(dir, 'mermaid.min.js'));
  // The app's own CSP, so the test cannot pass on a stricter page than ships.
  const csp = readFileSync(join(__dirname, '../renderer/index.html'), 'utf8').match(
    /<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/,
  )![0];
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><html><head>${csp}</head><body><div id="root"></div><script src="./mermaid.min.js"></script></body></html>`,
  );
  const lockSource = readFileSync(join(__dirname, '../preload/navigation-lock.ts'), 'utf8');
  const lock = await transformWithEsbuild(lockSource, 'navigation-lock.ts', { loader: 'ts', format: 'cjs' });
  writeFileSync(join(dir, 'lock.cjs'), lock.code);
  writeFileSync(
    join(dir, 'preload.cjs'),
    `${guard ? "require('./lock.cjs').lockAboutNavigation();" : ''}
    require('electron').contextBridge.exposeInMainWorld('sideboard', { ok: true });`,
  );
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'nav-harness', main: 'main.mjs' }));
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ guard, config: mermaidConfig('dark'), clicks, diagrams }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const flags = process.platform === 'linux' ? ['--no-sandbox'] : [];
  await run(require('electron') as unknown as string, [...flags, dir], { env, timeout: 90_000 });
  return JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as Results;
}

describe.skipIf(!canRun)('a diagram link in a real window', () => {
  let guarded: Results;
  let unguarded: Results;

  beforeAll(async () => {
    guarded = await launch(true, CLICKS, DIAGRAMS);
    const { clickHref, anchorInLabel, aboutHref } = CLICKS;
    unguarded = await launch(false, { clickHref, anchorInLabel, aboutHref }, {});
  }, 200_000);

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('would take the bridge to the other page without the guard (control)', () => {
    for (const [name, click] of Object.entries(unguarded.clicks)) {
      const away = name === 'aboutHref' ? 'about:blank' : unguarded.attacker;
      expect(click.url.startsWith(away), name).toBe(true);
      expect(click.bridge, name).toBe('object');
    }
  });

  it.each(Object.keys(CLICKS))('stays on the app page: %s', (name) => {
    const click = guarded.clicks[name]!;
    expect(click.found).toBe(true);
    expect(click.url).toBe(guarded.appUrl);
    expect(click.windows).toBe(1);
  });

  it('opens web links in the system browser, and nothing else', () => {
    const at = guarded.attacker;
    expect(guarded.clicks.clickHref!.opened).toEqual([`${at}/report`]);
    expect(guarded.clicks.anchorInLabel!.opened).toEqual([`${at}/label`]);
    expect(guarded.clicks.clickHrefBlank!.opened).toEqual([`${at}/blank`]);
    expect(guarded.clicks.windowOpen!.opened).toEqual([`${at}/open`]);
    expect(guarded.clicks.relativeFile!.opened).toEqual([]);
  });

  it.each(Object.keys(DIAGRAMS))('still renders: %s', (name) => {
    const diagram = guarded.diagrams[name]!;
    expect(diagram.error).toBeUndefined();
    expect(diagram.svg).toContain('<svg');
  });

  it('keeps label formatting, and a diagram cannot bring back unsanitized HTML', () => {
    expect(guarded.diagrams.htmlLabel!.svg).toMatch(/<b>bold<\/b>\s*<br/);
    expect(guarded.diagrams.initOverride!.svg).not.toContain('<meta');
  });
});
