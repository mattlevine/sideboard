import type { Command } from 'commander';
import {
  HISTORY_SIGNALS_LIMIT_DEFAULT,
  formatHistorySignals,
  parseHistorySince,
  readHistorySignals,
} from '@sideboard-ai/core';

/** `sideboard history signals` — recurring friction in this Mac's chat archive. Read-only. */
export function registerHistoryCommand(program: Command): void {
  const history = program.command('history').description('Read this Mac’s chat archive (Settings → History)');

  history
    .command('signals')
    .description(
      'Recurring friction in local chats and run logs: tool errors, crash recovers, failed chats, pushback. ' +
        'Tool calls a person interrupted (Stop or a mid-turn message) are counted apart, not as errors',
    )
    .option('--since <when>', 'window start: 7d, 36h, or an ISO date', '7d')
    .option('--limit <n>', 'signals to show', String(HISTORY_SIGNALS_LIMIT_DEFAULT))
    .option('--json', 'print the digest as JSON')
    .action((opts: { since: string; limit: string; json?: boolean }) => {
      const limit = Number.parseInt(opts.limit, 10);
      if (!Number.isFinite(limit) || limit < 1) throw new Error('--limit must be a positive number');
      const digest = readHistorySignals({ sinceMs: parseHistorySince(opts.since), limit });
      console.log(opts.json ? JSON.stringify(digest, null, 2) : formatHistorySignals(digest));
    });
}
