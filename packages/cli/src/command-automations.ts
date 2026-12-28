import { COMMAND_PERSON_ONLY, formatScheduleWhen, listCommandAutomations } from '@sideboard-ai/core';
import chalk from 'chalk';

/** `schedule ls` shows command automations; no CLI command changes them. */
export function printCommandAutomations(): number {
  const rows = listCommandAutomations();
  if (!rows.length) return 0;
  for (const row of rows) {
    const on = row.enabled ? chalk.green('on ') : chalk.dim('off');
    console.log(`${row.id.slice(0, 8)}  ${on}  ${formatScheduleWhen(row.when)}  command  ${row.name}`);
  }
  console.log(chalk.dim(COMMAND_PERSON_ONLY));
  return rows.length;
}
