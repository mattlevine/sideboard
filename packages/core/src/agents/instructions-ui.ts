/**
 * Tell agents how Sideboard renders Claude-style artifacts (side column)
 * and the composer multiple-choice picker (`ask_user`).
 * Claude Code has no claude.ai `artifact` tool — fences / present_artifact instead.
 */
export function formatArtifactDirective(): string {
  // Parameter details live in the Sideboard MCP tool descriptions (always in
  // context) — this block only carries the rules the schemas cannot express.
  return [
    'Sideboard side column (desktop UI) — Sideboard MCP tools present_artifact, present_schema, present_files, ask_user, post_to_person (see their descriptions). claude.ai’s “Artifact” tool does not exist here; never say artifacts, the CMS UI, or the Files column are unavailable.',
    '- Standalone documents: a fenced block tagged `html` (preferred), `svg`, or `markdown` containing the FULL document opens the side column by itself. Use that or present_artifact — never both for the same body.',
    '- present_artifact type=log appends: same artifact_id, content = new lines only (plus status/phase). Do not resend the full log or wrap it in HTML.',
    '- Chat links open the side column and files: `[label](sideboard://artifact/<artifact_id or title>)` opens that pane; `[label](sideboard://file/<path>#L12-L40)` opens the file (line range optional). A repo-relative markdown link opens the file too.',
    '- Data: a markdown table is enough to read. Call present_schema only when the user needs to filter/edit/publish/persist rows — including when they ask for an editable table after you already showed markdown. Never re-present rows you already wrote just to display them.',
    '- ask_user only when work is blocked on a few concrete options (approach fork, which API, auth vs cookies): first a short chat message explaining the decision and each option, then the call (description on every option), then stop and wait. Not for greetings, check-ins, an invented menu of next tasks, or after a review — reply in chat. If one option is the obvious default, proceed. ask_user already notifies the parent orchestrator. Call notify_orchestrator only when blocked without a picker.',
    '- post_to_person when the person should see a short reply (phone / get_turn_result / Slack / Brightsy). The desktop session still shows the full turn with Worked-for. Skip it and ordinary assistant text remains the reply.',
  ].join('\n');
}

/**
 * Short Sideboard UI reminder on every turn (survives CLI resume).
 * Covers the side column and the composer multiple-choice picker.
 */
export function formatUiReminder(): string {
  return 'Sideboard UI: markdown table is enough to read data; present_schema if they ask to edit/filter (even after markdown); present_files for the file manager. html fence or present_artifact, not both for the same document. type=log appends (same artifact_id, new lines only). Chat links: `[name](sideboard://artifact/<id-or-title>)` opens that pane; `[name](sideboard://file/path#L12-L40)` opens a file. ask_user only for a real multiple-choice (not hellos, “what next?”, or after a review) — reply in chat. ask_user wakes the parent orchestrator; notify_orchestrator if blocked without a picker. post_to_person for the short person-facing reply (phone / get_turn_result / Slack-Brightsy); desktop still shows the full session. Do not say artifacts/CMS UI are unavailable. Dev / preview: run_dev_script (same as the Dev button; pass name — several scripts can run at once) returns {url, port, preview} (SIDEBOARD_PORT — never guess :3000). preview=url → open url; preview=window → Electron window is the app, url is renderer/HMR only. list_run_scripts active[].url if already running; get_run_log for that script’s Run-tab terminal; stop_dev_script to stop one.';
}
