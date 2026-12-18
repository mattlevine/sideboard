/**
 * Tell agents how Sideboard renders Claude-style artifacts (side column)
 * and the composer multiple-choice picker (`ask_user`).
 * Claude Code has no claude.ai `artifact` tool — fences / present_artifact instead.
 */
export function formatArtifactDirective(): string {
  // How each tool behaves (log appends, schema vs table, when to ask_user) is
  // in its Sideboard MCP description, always in context. This block carries
  // only what no tool description says.
  return [
    'Sideboard side column (desktop UI): present_artifact, present_schema, present_files, and ask_user render here. claude.ai’s “Artifact” tool does not exist; never say artifacts, the CMS UI, or the Files column are unavailable.',
    '- A fenced block tagged `html` (preferred), `svg`, or `markdown` holding a full document also opens it.',
    '- Documents follow the app’s light/dark theme: colors as `:root` CSS variables, dark values under `@media (prefers-color-scheme: dark)` and `[data-theme="dark"]`, an explicit `body` background, SVG in `currentColor`.',
    '- Links: `[label](sideboard://artifact/<id or title>)` opens that pane; `[label](sideboard://file/<path>#L12-L40)` or a repo-relative link opens a file.',
  ].join('\n');
}

/**
 * Short Sideboard UI reminder on every turn (survives CLI resume): the same
 * facts as {@link formatArtifactDirective}, which no tool description states.
 */
export function formatUiReminder(): string {
  return 'Sideboard UI: present_artifact / present_schema / present_files / ask_user render here (never say they are unavailable). A fenced `html`/`svg`/`markdown` full document opens the side column. Links: `sideboard://artifact/<id-or-title>`, `sideboard://file/path#L12-L40`.';
}
