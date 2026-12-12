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
    '- A fenced block tagged `html` (preferred), `svg`, or `markdown` holding a FULL document also opens the side column.',
    '- Chat links: `[label](sideboard://artifact/<artifact_id or title>)` opens that pane; `[label](sideboard://file/<path>#L12-L40)` opens a file (line range optional), as does a repo-relative markdown link.',
  ].join('\n');
}

/**
 * Short Sideboard UI reminder on every turn (survives CLI resume): the same
 * facts as {@link formatArtifactDirective}, which no tool description states.
 */
export function formatUiReminder(): string {
  return 'Sideboard UI: present_artifact / present_schema / present_files / ask_user render here (never say they are unavailable). A fenced `html`/`svg`/`markdown` full document also opens the side column. Chat links: `[name](sideboard://artifact/<id-or-title>)` opens that pane; `[name](sideboard://file/path#L12-L40)` opens a file.';
}
