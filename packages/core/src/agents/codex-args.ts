/**
 * The `codex exec` command line of one turn, the same for a local chat and a
 * cloud one. Options must come before the prompt and the `resume`
 * subcommand: `codex exec resume` does not accept `--cd` / `--sandbox` after
 * SESSION_ID PROMPT (Codex ≥0.147).
 */
export function codexExecArgs(o: {
  /** A `-p` profile holding secret MCP env, if one was written. */
  profile?: string | undefined;
  cwd: string;
  sandbox: string;
  /** Shell environment and sandbox network/writable-root overrides. */
  gitArgs: string[];
  model: string | undefined;
  effort: string;
  /** `-c` overrides: MCP servers, plugin isolation, a Connector's base URL. */
  overrides: string[];
  sessionId: string | null;
  /** The prompt, or `-` to read it from stdin. */
  promptArg: string;
}): string[] {
  const execOpts = [
    ...(o.profile ? ['-p', o.profile] : []),
    // Global orchestration cwd is not a git repo; Codex ≥0.147 refuses to start without this.
    '--skip-git-repo-check',
    '--cd',
    o.cwd,
    '--json',
    '--sandbox',
    o.sandbox,
    // `codex exec` rejects `--ask-for-approval` (global-only on newer CLIs).
    '-c',
    'approval_policy="never"',
    ...o.gitArgs,
    ...(o.model ? ['--model', o.model] : []),
    ...(o.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(o.effort)}`] : []),
    ...o.overrides,
  ];
  return o.sessionId ? ['exec', ...execOpts, 'resume', o.sessionId, o.promptArg] : ['exec', ...execOpts, o.promptArg];
}
