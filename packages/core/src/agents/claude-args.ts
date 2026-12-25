import type { ThinkingEffort } from '../types/thinking-effort.js';

/**
 * The `claude -p` command line of one turn, the same for a local chat and a
 * cloud one. The prompt is plain text: stream-json input was merged into the
 * API request and tripped Claude's cache_control limit ("Found 5") after
 * Sideboard stopped adding one.
 */
export function claudeCliArgs(o: {
  promptText: string;
  /** The prompt goes on stdin (too long for an argument). */
  useStdin: boolean;
  mode: string;
  systemPrompt: string | undefined;
  mcpArgs: string[];
  chrome: boolean;
  allowedTools: string[];
  model: string | null | undefined;
  effort: ThinkingEffort;
  sessionId: string | null;
}): string[] {
  const args = [
    '-p',
    ...(o.useStdin ? [] : [o.promptText]),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    o.mode,
    ...(o.mode === 'bypassPermissions' ? ['--dangerously-skip-permissions'] : []),
  ];
  if (o.systemPrompt) args.push('--append-system-prompt', o.systemPrompt);
  args.push(...o.mcpArgs);
  if (o.chrome) args.push('--chrome');
  if (o.useStdin) args.push('--input-format', 'text');
  for (const tool of o.allowedTools) args.push('--allowedTools', tool);
  if (o.model) args.push('--model', o.model);
  args.push('--effort', o.effort);
  if (o.sessionId) args.push('--resume', o.sessionId);
  return args;
}
