/**
 * A command automation runs without a shell: this splits the typed command
 * into a program and its arguments, and refuses what only a shell would act on.
 */

/** Unquoted, a shell would treat these specially; here they would pass through as text. */
const SHELL_ONLY = new Set(['|', '&', ';', '<', '>', '(', ')', '`', '$', '*']);

function noShell(char: string): Error {
  return new Error(
    `The command runs without a shell, so ${char} does nothing here. Put it in a script, or quote it if it is meant as text.`,
  );
}

export function splitCommand(command: string): string[] {
  const argv: string[] = [];
  let word: string | null = null;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    if (quote) {
      const next = command[i + 1];
      if (char === quote) quote = null;
      else if (quote === '"' && char === '\\' && (next === '"' || next === '\\' || next === '$')) {
        word += next;
        i += 1;
      } else if (quote === '"' && (char === '$' || char === '`')) throw noShell(char);
      else word += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (char === '\\') {
      const next = command[(i += 1)];
      if (next === undefined) throw new Error('The command ends with a backslash');
      // A backslash at the end of a line joins the next one.
      if (next !== '\n') word = (word ?? '') + next;
    } else if (char === ' ' || char === '\t' || char === '\r') {
      if (word != null) argv.push(word);
      word = null;
    } else if (char === '\n') {
      throw new Error('One command only. Put more than one step in a script.');
    } else if (SHELL_ONLY.has(char) || (char === '~' && word == null)) {
      throw noShell(char);
    } else word = (word ?? '') + char;
  }
  if (quote) throw new Error('A quote in the command is not closed');
  if (word != null) argv.push(word);
  if (!argv[0]) throw new Error('A command is required');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
    throw new Error('Set NAME=value under Variables, not in front of the command');
  }
  return argv;
}
