import { CARD_BRIDGE_JS } from './card-bridge.js';
import { CARD_RENDER_JS } from './card-render.js';

export type SideboardCardKind = 'artifact' | 'board' | 'fleet' | 'question';

/**
 * Theme: the host's MCP Apps CSS variables win; the fallbacks follow the
 * system scheme (or the host's `theme`). Marks follow the desktop rules:
 * idle draws nothing, blocked is a yellow stripe with a secondary reason line,
 * tags are muted text, a pill is the pull request.
 */
const CARD_CSS = `
:root {
  color-scheme: light;
  --sb-bg: var(--color-background-primary, #ffffff);
  --sb-bg-2: var(--color-background-secondary, #f5f5f4);
  --sb-text: var(--color-text-primary, #1c1c1c);
  --sb-text-2: var(--color-text-secondary, #5f5f5c);
  --sb-border: var(--color-border-secondary, rgba(0, 0, 0, 0.1));
  --sb-accent: var(--color-text-info, #2563eb);
  --sb-warn: var(--color-border-warning, #d4a017);
  --sb-danger: var(--color-text-danger, #c2410c);
  --sb-ok: var(--color-text-success, #15803d);
  --sb-font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  --sb-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  --sb-radius: var(--border-radius-md, 8px);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --sb-bg: var(--color-background-primary, #1f1f1e);
    --sb-bg-2: var(--color-background-secondary, #2a2a28);
    --sb-text: var(--color-text-primary, #ececea);
    --sb-text-2: var(--color-text-secondary, #a3a39e);
    --sb-border: var(--color-border-secondary, rgba(255, 255, 255, 0.12));
    --sb-accent: var(--color-text-info, #7aa7ff);
  }
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --sb-bg: var(--color-background-primary, #1f1f1e);
  --sb-bg-2: var(--color-background-secondary, #2a2a28);
  --sb-text: var(--color-text-primary, #ececea);
  --sb-text-2: var(--color-text-secondary, #a3a39e);
  --sb-border: var(--color-border-secondary, rgba(255, 255, 255, 0.12));
  --sb-accent: var(--color-text-info, #7aa7ff);
}
* { box-sizing: border-box; }
html { background: var(--sb-bg); }
body { margin: 0; }
body { font: 13px/1.5 var(--sb-font); color: var(--sb-text); }
#root { padding: 12px 14px; }
.bar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-height: 24px; }
.brand { flex: none; color: var(--sb-text); }
.title { font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted, .more { color: var(--sb-text-2); font-size: 12px; }
.bar .title { flex: none; max-width: 60%; }
.bar .muted { flex: 0 1 auto; min-width: 0; margin-right: auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.note { color: var(--sb-text-2); margin: 4px 0; }
.note.error, .status.error { color: var(--sb-danger); }
a { color: var(--sb-accent); text-decoration: none; }
a:hover { text-decoration: underline; }
button { font: inherit; border-radius: var(--sb-radius); border: 1px solid var(--sb-border); background: var(--sb-bg); color: var(--sb-text); padding: 4px 12px; cursor: pointer; }
button.ghost { border-color: transparent; background: transparent; color: var(--sb-text-2); padding: 2px 8px; }
button.ghost:hover { background: var(--sb-bg-2); color: var(--sb-text); }
button.primary { background: var(--sb-accent); border-color: var(--sb-accent); color: #fff; font-weight: 500; }
button:disabled { opacity: 0.45; cursor: default; }
.dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex: none; background: var(--sb-text-2); }
.dot.running { background: var(--sb-accent); animation: pulse 1.4s ease-in-out infinite; }
.dot.ok { background: var(--sb-ok); }
.dot.failed { background: var(--sb-danger); }
.dot.queued { background: transparent; border: 1.5px solid var(--sb-text-2); }
@keyframes pulse { 50% { opacity: 0.35; } }
pre, code { font-family: var(--sb-mono); font-size: 12px; }
pre { background: var(--sb-bg-2); border-radius: var(--sb-radius); padding: 10px 12px; overflow: auto; margin: 8px 0; }
pre.log { max-height: 420px; white-space: pre-wrap; word-break: break-word; }
:not(pre) > code { background: var(--sb-bg-2); padding: 1px 4px; border-radius: 4px; }
.md h1, .md h2, .md h3, .md h4 { margin: 14px 0 6px; line-height: 1.3; }
.md h1 { font-size: 18px; } .md h2 { font-size: 15px; } .md h3, .md h4, .md h5, .md h6 { font-size: 13px; }
.md > :first-child { margin-top: 0; }
.md p, .md ul, .md ol { margin: 6px 0; }
.md ul, .md ol { padding-left: 20px; }
.md li.task { list-style: none; margin-left: -18px; }
.md blockquote { margin: 8px 0; padding-left: 10px; border-left: 3px solid var(--sb-border); color: var(--sb-text-2); }
.md hr { border: 0; border-top: 1px solid var(--sb-border); margin: 12px 0; }
.table { overflow-x: auto; margin: 8px 0; }
table { border-collapse: collapse; font-size: 12px; }
th, td { border: 1px solid var(--sb-border); padding: 4px 8px; text-align: left; vertical-align: top; }
th { background: var(--sb-bg-2); font-weight: 600; }
details summary { cursor: pointer; color: var(--sb-text-2); }
.artifact-frame { width: 100%; height: 360px; border: 0; border-radius: var(--sb-radius); background: #fff; display: block; }
section { margin-top: 10px; }
section h3 { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--sb-text-2); margin: 0 0 2px; }
section ul { list-style: none; margin: 0; padding: 0; }
.row { padding: 6px 8px; border-radius: 6px; border-left: 3px solid transparent; }
.row:hover { background: var(--sb-bg-2); }
.row.blocked { border-left-color: var(--sb-warn); }
.row-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mark { width: 8px; display: inline-flex; flex: none; }
.row-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.row-meta { color: var(--sb-text-2); font-size: 12px; padding-left: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.reason { color: var(--sb-text-2); font-size: 12px; padding-left: 14px; }
.tag { color: var(--sb-text-2); }
.pill { flex: none; font-size: 11px; padding: 0 7px; border: 1px solid var(--sb-border); border-radius: 999px; color: var(--sb-text-2); }
.pill:hover { color: var(--sb-accent); border-color: var(--sb-accent); text-decoration: none; }
fieldset.q { border: 0; margin: 0 0 12px; padding: 0; min-width: 0; }
fieldset.q legend { padding: 0; margin-bottom: 6px; }
.q-text { display: block; font-weight: 600; font-size: 14px; }
.chip { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--sb-text-2); margin-bottom: 2px; }
.opt { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border: 1px solid var(--sb-border); border-radius: var(--sb-radius); margin-bottom: 6px; cursor: pointer; }
.opt:hover { background: var(--sb-bg-2); }
.opt:has(input:checked) { border-color: var(--sb-accent); }
.opt input { margin-top: 3px; }
.opt > span { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.opt-label { font-weight: 500; }
.opt-desc { color: var(--sb-text-2); font-size: 12px; }
.other-text { margin-top: 4px; font: inherit; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--sb-border); background: var(--sb-bg); color: var(--sb-text); width: 100%; }
.org { border-top: 1px solid var(--sb-border); padding-top: 8px; }
.org-head { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 0 8px; }
.org-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.org-tag { color: var(--sb-text-2); font-size: 12px; white-space: nowrap; margin-right: auto; }
.org-goal { color: var(--sb-text-2); font-size: 12px; padding: 0 8px 2px 22px; }
.org ul { margin-top: 2px; }
.acts { display: inline-flex; flex: none; gap: 2px; }
.org-head .acts { margin-left: auto; }
.org-tag + .acts { margin-left: 0; }
.acts button { flex: none; font-size: 12px; padding: 0 8px; opacity: 0; }
.row:hover .acts button, .org-head:hover .acts button, .acts button:focus-visible, .acts button:disabled { opacity: 1; }
.actions { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.status { color: var(--sb-text-2); font-size: 12px; margin-right: auto; }
`;

/** Full HTML document served at ui://sideboard/<kind>. Static; data arrives over the bridge. */
export function sideboardCardHtml(kind: SideboardCardKind): string {
  return [
    '<!doctype html>',
    `<html lang="en" data-card="${kind}">`,
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Sideboard ${kind}</title>`,
    `<style>${CARD_CSS}</style></head>`,
    '<body><div id="root"></div>',
    `<script>${CARD_RENDER_JS}\n${CARD_BRIDGE_JS}</script>`,
    '</body></html>',
  ].join('\n');
}
