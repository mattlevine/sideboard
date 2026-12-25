/**
 * The guard and the mermaid settings in a real Electron window: a diagram link
 * cannot take the window (and its preload bridge) to another page.
 * Skipped where Electron cannot open a window, unless REQUIRE_ELECTRON_TEST=1.
 */
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mermaidConfig } from '../renderer/src/lib/mermaid-config';
import { appCsp, canRunElectron, compiled, harnessDir, require, runElectron } from './testing/run-electron';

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
  mailLink: { chart: flow('A[Write to us]\n  click A href "mailto:a@example.com" _self') },
  mailLinkBlank: { chart: flow('A[Write to us]\n  click A href "mailto:b@example.com" _blank') },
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
  const dir = harnessDir();
  dirs.push(dir);
  const guardCode = await compiled('main/navigation-guard.ts', 'esm');
  writeFileSync(join(dir, 'guard.mjs'), guardCode.replace('"./external-links"', '"./external-links.mjs"'));
  writeFileSync(join(dir, 'external-links.mjs'), await compiled('main/external-links.ts', 'esm'));
  copyFileSync(join(__dirname, 'testing/navigation-harness.mjs'), join(dir, 'main.mjs'));
  copyFileSync(require.resolve('mermaid/dist/mermaid.min.js'), join(dir, 'mermaid.min.js'));
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><html><head>${appCsp()}</head><body><div id="root"></div><script src="./mermaid.min.js"></script></body></html>`,
  );
  writeFileSync(join(dir, 'lock.cjs'), await compiled('preload/navigation-lock.ts', 'cjs'));
  writeFileSync(
    join(dir, 'preload.cjs'),
    `${guard ? "require('./lock.cjs').lockAboutNavigation();" : ''}
    require('electron').contextBridge.exposeInMainWorld('sideboard', { ok: true });`,
  );
  return runElectron<Results>(dir, { guard, config: mermaidConfig('dark'), clicks, diagrams });
}

describe.skipIf(!canRunElectron)('a diagram link in a real window', () => {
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

  it('opens web and mail links outside, and nothing else', () => {
    const at = guarded.attacker;
    expect(guarded.clicks.clickHref!.opened).toEqual([`${at}/report`]);
    expect(guarded.clicks.anchorInLabel!.opened).toEqual([`${at}/label`]);
    expect(guarded.clicks.clickHrefBlank!.opened).toEqual([`${at}/blank`]);
    expect(guarded.clicks.windowOpen!.opened).toEqual([`${at}/open`]);
    expect(guarded.clicks.mailLink!.opened).toEqual(['mailto:a@example.com']);
    expect(guarded.clicks.mailLinkBlank!.opened).toEqual(['mailto:b@example.com']);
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
