import type { ThinkingEffort } from '../types/thinking-effort.js';

/**
 * The `claude -p` command line of one turn, the same for a local chat and a
 * cloud one. The prompt is plain text: stream-json input was merged into the
 * API request and tripped Claude's cache_control limit ("Found 5") after
 * Sideboard stopped adding one. A cloud turn is the exception: its permission
 * channel needs stream-json input, and it sends one plain string with no
 * cache_control, as the SDK does for a local chat.
 */
export function claudeCliArgs(o: {
  promptText: string;
  /** The prompt goes on stdin (too long for an argument). */
  useStdin: boolean;
  /** The prompt and permission answers go on stdin as stream-json (a cloud turn's permission channel). */
  channel?: boolean | undefined;
  mode: string;
  systemPrompt: string | undefined;
  mcpArgs: string[];
  chrome: boolean;
  allowedTools: string[];
  /** Claude's own tools this turn has; unset, all of them. */
  tools?: string | undefined;
  /** Tools taken away whatever else allows them. */
  disallowedTools?: string[] | undefined;
  /** The repository's permission rules (repo-permission-rules.ts). */
  settings?: string | undefined;
  model: string | null | undefined;
  effort: ThinkingEffort;
  sessionId: string | null;
}): string[] {
  const args = [
    '-p',
    ...(o.useStdin || o.channel ? [] : [o.promptText]),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    o.mode,
    ...(o.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
  ];
  if (o.systemPrompt) args.push('--append-system-prompt', o.systemPrompt);
  if (o.settings) args.push('--settings', o.settings);
  args.push(...o.mcpArgs);
  if (o.chrome) args.push('--chrome');
  if (o.channel) args.push('--input-format', 'stream-json', '--permission-prompt-tool', 'stdio');
  else if (o.useStdin) args.push('--input-format', 'text');
  if (o.tools !== undefined) args.push('--tools', o.tools);
  for (const tool of o.allowedTools) args.push('--allowedTools', tool);
  for (const tool of o.disallowedTools ?? []) args.push('--disallowedTools', tool);
  if (o.model) args.push('--model', o.model);
  args.push('--effort', o.effort);
  if (o.sessionId) args.push('--resume', o.sessionId);
  return args;
}
