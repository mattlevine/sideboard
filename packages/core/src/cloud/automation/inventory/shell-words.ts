/**
 * A shell command line, as the inventory reads it: which programs it starts,
 * where each is run from, and the files it names. Nothing is expanded but the
 * home folder; a word that holds anything else is left out.
 */
import { posix } from 'node:path';
import type { Where } from './source-model.js';

export interface ShellCommand {
  /** The program and its arguments, as written. */
  argv: string[];
  cwd: string;
}

export interface ShellRead {
  commands: ShellCommand[];
  /** Full paths named as arguments or read from. */
  reads: string[];
  /** Full paths redirected to. */
  writes: string[];
  /** Whether a part could not be read: a substitution, a here-document or a variable. */
  partial: boolean;
}

interface Word {
  text: string;
  /** An operator such as `&&`, `|` or `>`, never one that was quoted. */
  op: boolean;
  unknown: boolean;
}

const OPERATORS = ['&&', '||', ';;', '>>', '<<', '2>&1', '&>', '>&', ';', '|', '&', '>', '<', '(', ')', '\n'];

function words(line: string, home: string): Word[] {
  const out: Word[] = [];
  let text = '';
  let has = false;
  let unknown = false;
  const end = () => {
    if (has) out.push({ text, op: false, unknown });
    text = '';
    has = false;
    unknown = false;
  };
  const variable = (at: number): number => {
    const match = /^\$(\{HOME\}|HOME\b)/.exec(line.slice(at));
    if (match) {
      text += home;
      return at + match[0].length;
    }
    unknown = true;
    text += '$';
    return at + 1;
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    const op = OPERATORS.find((o) => line.startsWith(o, i) && (o !== '2>&1' || !has));
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      text += line.slice(i + 1, close < 0 ? line.length : close);
      has = true;
      i = close < 0 ? line.length : close + 1;
    } else if (c === '"') {
      has = true;
      for (i += 1; i < line.length && line[i] !== '"'; ) {
        if (line[i] === '\\' && '"\\$`\n'.includes(line[i + 1] ?? '')) {
          text += line[i + 1];
          i += 2;
        } else if (line[i] === '$') i = variable(i);
        else {
          if (line[i] === '`') unknown = true;
          text += line[i];
          i += 1;
        }
      }
      i += 1;
    } else if (c === '\\') {
      if (line[i + 1] !== '\n') {
        text += line[i + 1] ?? '';
        has = true;
      }
      i += 2;
    } else if (c === ' ' || c === '\t') {
      end();
      i += 1;
    } else if (c === '#' && !has) {
      while (i < line.length && line[i] !== '\n') i += 1;
    } else if (c === '$') {
      has = true;
      i = variable(i);
    } else if (op) {
      end();
      out.push({ text: op, op: true, unknown: false });
      i += op.length;
    } else {
      if (c === '`') unknown = true;
      text += c;
      has = true;
      i += 1;
    }
  }
  end();
  return out;
}

const looksLikeFile = (word: string) => !word.startsWith('-') && !/[*?{}<>|=\n]|:\/\//.test(word) && (word.includes('/') || /[\w-]\.[A-Za-z0-9]{1,8}$/.test(word));

/** Programs that name a file without reading what is in it. */
const NAMES_ONLY = new Set('ls rm rmdir mkdir touch chmod chown stat test [ [[ echo printf find du df which realpath readlink basename dirname wc open'.split(' '));
/** Programs whose last argument is what they write. */
const COPIES = new Set(['cp', 'mv', 'ln', 'rsync']);

/** Words that start a line without being the program. */
const PREFIXES = new Set(['env', 'exec', 'nohup', 'time', 'timeout', 'command', 'nice']);

export function shellCommands(line: string, where: Where): ShellRead {
  const read: ShellRead = { commands: [], reads: [], writes: [], partial: false };
  let cwd = where.cwd;
  const full = (word: string) => posix.resolve(cwd, word === '~' || word.startsWith('~/') ? posix.join(where.home, word.slice(1)) : word);
  let argv: Word[] = [];
  let redirect: string | null = null;
  const close = () => {
    let at = 0;
    while (argv[at] && (/^[A-Za-z_]\w*=/.test(argv[at]!.text) || PREFIXES.has(argv[at]!.text) || /^\d+[smh]?$/.test(argv[at]!.text))) at += 1;
    const rest = argv.slice(at);
    argv = [];
    const program = rest[0];
    if (!program) return;
    if (program.text === 'cd') {
      if (rest[1] && !rest[1].unknown) cwd = full(rest[1].text);
      return;
    }
    if (program.unknown) return;
    read.commands.push({ argv: rest.map((w) => w.text), cwd });
    const name = posix.basename(program.text);
    if (program.text.includes('/')) read.reads.push(full(program.text));
    if (NAMES_ONLY.has(name)) return;
    const files = rest.slice(1).filter((w) => !w.unknown && looksLikeFile(w.text));
    const target = COPIES.has(name) && files.length > 1 ? files.pop() : null;
    if (target) read.writes.push(full(target.text));
    for (const word of name === 'tee' ? [] : files) read.reads.push(full(word.text));
    if (name === 'tee') read.writes.push(...files.map((w) => full(w.text)));
  };
  const all = words(line, where.home);
  for (const word of all) {
    if (word.unknown) read.partial = true;
    if (word.op) {
      if (word.text === '<<') read.partial = true;
      if (word.text === '>' || word.text === '>>' || word.text === '&>') redirect = 'write';
      else if (word.text === '<') redirect = 'read';
      else if (word.text === '<<') {
        // What follows is the text fed in, not commands.
        close();
        break;
      } else if (word.text !== '2>&1' && word.text !== '>&') close();
      continue;
    }
    if (redirect) {
      if (!word.unknown && !/^\/dev\//.test(word.text) && !/^\d+$/.test(word.text)) (redirect === 'write' ? read.writes : read.reads).push(full(word.text));
      redirect = null;
      continue;
    }
    argv.push(word);
  }
  close();
  return read;
}
