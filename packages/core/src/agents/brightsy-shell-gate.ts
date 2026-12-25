/**
 * Which Brightsy shell commands run without asking: only those shown to do
 * nothing but read inside the checkout. Nothing sandboxes the shell, so the
 * rule is an allow list, never a list of bad patterns: a program, flag,
 * expansion, or redirect this file does not know asks the person.
 */
import { isCredentialPath, resolveToolPath } from './brightsy-local-tools.js';

/** `/dev/null` and `2>&1` change no file. */
const HARMLESS_REDIRECT = /^(?:[12]?> ?\/dev\/null|2>&1)(?=$|[ \t\n;|&])/;

/** Expansion, globbing, grouping, redirects, comments, escapes: all change what runs. */
const UNPROVABLE_CHAR = /[$`\\<>(){}*?[#]/;

/**
 * The command as the simple commands bash would run, quotes removed, or null
 * when it uses anything this reader does not model.
 */
export function readSimpleCommands(command: string): string[][] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (word === null) {
      const redirect = HARMLESS_REDIRECT.exec(command.slice(i));
      if (redirect) {
        i += redirect[0].length - 1;
        continue;
      }
    }
    if (c === ' ' || c === '\t') endWord();
    else if (c === '\n' || c === ';') endCommand();
    else if (c === '|' || (c === '&' && command[i + 1] === '&')) {
      if (command[i + 1] === c) i++;
      endCommand();
    } else if (c === '&') return null;
    else if (c === "'" || c === '"') {
      const close = command.indexOf(c, i + 1);
      if (close < 0) return null;
      const text = command.slice(i + 1, close);
      // Double quotes still expand `$`, backticks and escapes.
      if (c === '"' && /[$`\\]/.test(text)) return null;
      word = (word ?? '') + text;
      i = close;
    } else if (c === '~' && (word === null || /[=:]$/.test(word))) return null;
    else if (UNPROVABLE_CHAR.test(c)) return null;
    else word = (word ?? '') + c;
  }
  endCommand();
  return commands;
}

type Rule = {
  flags: RegExp;
  /** What the other words are: files to check, or text that opens nothing. */
  operands: 'paths' | 'text' | 'grep' | 'none';
};

const PROGRAMS: Record<string, Rule> = {
  // No -L/-H: listing does not follow links out.
  ls: { flags: /^-[1aAcCdFGhlmnopqrRsStTux]+$/, operands: 'paths' },
  cat: { flags: /^-[benstv]+$/, operands: 'paths' },
  head: { flags: /^-(?:[nc]\d*|q|\d+)$/, operands: 'paths' },
  tail: { flags: /^-(?:[nc]\+?\d*|q|r|\d+)$/, operands: 'paths' },
  wc: { flags: /^-[clmwL]+$/, operands: 'paths' },
  stat: { flags: /^-[Lflnqrsx]+$/, operands: 'paths' },
  // No -r/-R (it would open every file, keys included), -f or -e.
  grep: { flags: /^-(?:[abcEFHhIiLlnoPqsvwxz]+|[ABCm]\d*)$|^--color(?:=\w+)?$/, operands: 'grep' },
  pwd: { flags: /^-[LP]$/, operands: 'text' },
  which: { flags: /^-[as]+$/, operands: 'text' },
  echo: { flags: /^-[neE]+$/, operands: 'text' },
  basename: { flags: /^-a$/, operands: 'text' },
  dirname: { flags: /^-z$/, operands: 'text' },
};

/** Flags of git's reading commands that write nothing and start no program. */
const GIT_READ_FLAGS =
  /^(?:-\d+|-n\d*|-[abprsuvwz]|-U\d+|-L\d+,\d+|--(?:stat|shortstat|numstat|name-only|name-status|oneline|graph|all|cached|staged|short|branch|porcelain(?:=v[12])?|abbrev-ref|show-toplevel|verify|others|modified|deleted|exclude-standard|no-color|no-ext-diff|no-textconv|decorate|reverse|first-parent|merges|no-merges|follow|patch|quiet|symbolic-full-name|max-count=\d+|unified=\d+|since=[\w .:-]+|author=[\w .@<>-]+|(?:pretty|format)=[^/]*))$/;

const GIT: Record<string, Rule> = {
  status: { flags: GIT_READ_FLAGS, operands: 'paths' },
  log: { flags: GIT_READ_FLAGS, operands: 'paths' },
  diff: { flags: GIT_READ_FLAGS, operands: 'paths' },
  show: { flags: GIT_READ_FLAGS, operands: 'paths' },
  blame: { flags: GIT_READ_FLAGS, operands: 'paths' },
  'rev-parse': { flags: GIT_READ_FLAGS, operands: 'paths' },
  'ls-files': { flags: GIT_READ_FLAGS, operands: 'paths' },
  // A name after `git branch` creates it, so only listing is allowed.
  branch: { flags: /^(?:-[arv]+|--(?:all|remotes|list|show-current|no-color|verbose))$/, operands: 'none' },
};

const own = (table: Record<string, Rule>, key: string): Rule | undefined =>
  Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

async function pathReason(cwd: string, word: string): Promise<string | null> {
  // The shell follows a link before `..`, so the text alone cannot say where it lands.
  if (word.split('/').includes('..')) return `It names a path with ".." (${word}).`;
  const { abs, inside } = await resolveToolPath(cwd, word);
  if (!inside) return `It names a path outside the workspace (${word}).`;
  // `HEAD:.env` names the file after the colon.
  if ([abs, word, word.slice(word.lastIndexOf(':') + 1)].some(isCredentialPath)) {
    return `It names a file that usually holds keys (${word}).`;
  }
  return null;
}

async function simpleCommandReason(cwd: string, words: string[]): Promise<string | null> {
  let [program, ...args] = words as [string, ...string[]];
  let rule = own(PROGRAMS, program);
  if (program === 'git') {
    if (args[0] === '--no-pager') args = args.slice(1);
    program = `git ${args[0] ?? ''}`;
    rule = own(GIT, args[0] ?? '');
    args = args.slice(1);
  }
  if (!rule) return `\`${program}\` is not one of the commands known to only read.`;
  let flagsDone = false;
  let patternPending = rule.operands === 'grep';
  for (const arg of args) {
    if (!flagsDone && arg === '--') flagsDone = true;
    else if (!flagsDone && arg.length > 1 && arg.startsWith('-')) {
      if (!rule.flags.test(arg)) return `\`${program} ${arg}\` is not known to only read.`;
    } else if (patternPending) patternPending = false;
    else if (rule.operands === 'none') return `\`${program} ${arg}\` is not known to only read.`;
    else if (rule.operands !== 'text') {
      const reason = await pathReason(cwd, arg);
      if (reason) return reason;
    }
  }
  return null;
}

/** Why a shell command waits for the person, or null when it only reads inside the workspace. */
export async function shellNeedsApproval(cwd: string, command: string): Promise<string | null> {
  const commands = readSimpleCommands(command);
  if (!commands) {
    return 'It uses expansion, a glob, a redirect, or other syntax Sideboard cannot check.';
  }
  for (const words of commands) {
    const reason = await simpleCommandReason(cwd, words);
    if (reason) return reason;
  }
  return null;
}
