/** Split an Arguments field like a shell: whitespace separates, quotes group. */
export function splitMcpArgs(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/**
 * Inverse of {@link splitMcpArgs} for editing a saved server, losslessly:
 * an argument with whitespace or quotes is single-quoted, and each `'` in it
 * rides as `"'"` (adjacent quoted pieces join into one argument).
 */
export function joinMcpArgs(args: string[] | undefined): string {
  return (args ?? [])
    .map((a) =>
      a !== '' && !/[\s"']/.test(a)
        ? a
        : a
            .split("'")
            .map((piece) => `'${piece}'`)
            .join(`"'"`),
    )
    .join(' ');
}

/** Args to save: the stored array unless the person edited the field. */
export function argsForSave(saved: string[] | undefined, text: string, edited: boolean): string[] {
  return !edited && saved ? saved : splitMcpArgs(text);
}

/** "Connected · 13 tools", "Needs sign-in", "Failed", "Not tested". */
export function mcpStatusLabel(
  status: { state: 'connected' | 'needs-auth' | 'failed'; tools?: number } | undefined,
): string {
  if (!status) return 'Not tested';
  if (status.state === 'connected') {
    const n = status.tools ?? 0;
    return `Connected · ${n} tool${n === 1 ? '' : 's'}`;
  }
  return status.state === 'needs-auth' ? 'Needs sign-in' : 'Failed';
}

/** A remote server's sign-in line. */
export function mcpSignInLabel(oauth: { state: 'connected' | 'needs-auth' } | undefined): string {
  if (!oauth) return 'Not signed in';
  return oauth.state === 'needs-auth' ? 'Sign-in expired' : 'Signed in';
}

/** A registered project path as core stores a server scope (no trailing slash). */
export function repoKey(path: string): string {
  return path.trim().replace(/\/+$/, '');
}
