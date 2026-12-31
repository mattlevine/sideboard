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
  /** Variables it reads. */
  env: string[];
  /** Whether a part could not be read: a substitution, a here-document or a variable. */
  partial: boolean;
}

interface Word {
  text: string;
  /** An operator such as `&&`, `|` or `>`, never one that was quoted. */
  op: boolean;
  unknown: boolean;
}

const OPERATORS = ['&&', '||', ';;', '>>', '<<<', '<<-', '<<', '2>&1', '&>', '>&', ';', '|', '&', '>', '<', '(', ')', '\n'];

function words(line: string, home: string, env: Set<string>): Word[] {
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
    const name = /^\$\{?([A-Za-z_]\w*)/.exec(line.slice(at, at + 130))?.[1];
    if (name) env.add(name);
    return at + 1;
  };
  /** Here-documents opened on this line: their text is skipped, not read as commands. */
  const ends: string[] = [];
  const skipBodies = (from: number): number => {
    let at = from;
    for (const end of ends.splice(0)) {
      while (at < line.length) {
        const stop = line.indexOf('\n', at);
        const next = stop < 0 ? line.length : stop + 1;
        const found = line.slice(at, stop < 0 ? line.length : stop).trim() === end;
        at = next;
        if (found) break;
      }
    }
    return at;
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
      if (op === '<<' || op === '<<-') {
        const word = /^[ \t]*\\?(["']?)([\w.-]+)\1/.exec(line.slice(i, i + 200));
        if (word) {
          ends.push(word[2]!);
          i += word[0].length;
        }
      } else if (op === '\n' && ends.length) i = skipBodies(i);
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
const PREFIXES = new Set(['env', 'exec', 'nohup', 'time', 'timeout', 'command', 'nice', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{']);
const SHELLS = /^(ba|z|da)?sh$/;

export function shellCommands(line: string, where: Where, depth = 0): ShellRead {
  const read: ShellRead = { commands: [], reads: [], writes: [], env: [], partial: false };
  const env = new Set<string>();
  let cwd = where.cwd;
  const outer: string[] = [];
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
      else read.partial = true;
      return;
    }
    if (program.unknown) return;
    const name = posix.basename(program.text);
    // `bash -c '…'` is the commands inside it.
    const flag = SHELLS.test(name) ? rest.findIndex((w) => /^-[a-z]*c$/.test(w.text)) : -1;
    if (flag > 0 && rest[flag + 1] && depth < 3) {
      const inner = shellCommands(rest[flag + 1]!.text, { home: where.home, cwd }, depth + 1);
      read.commands.push(...inner.commands);
      read.reads.push(...inner.reads);
      read.writes.push(...inner.writes);
      for (const v of inner.env) env.add(v);
      read.partial ||= inner.partial;
      return;
    }
    read.commands.push({ argv: rest.map((w) => w.text), cwd });
    if (program.text.includes('/')) read.reads.push(full(program.text));
    if (NAMES_ONLY.has(name)) return;
    const files = rest.slice(1).filter((w) => !w.unknown && looksLikeFile(w.text));
    const target = COPIES.has(name) && files.length > 1 ? files.pop() : null;
    if (target) read.writes.push(full(target.text));
    for (const word of files) (name === 'tee' ? read.writes : read.reads).push(full(word.text));
  };
  for (const word of words(line, where.home, env)) {
    if (word.unknown) read.partial = true;
    if (word.op) {
      if (word.text === '<<' || word.text === '<<-') read.partial = true;
      if (word.text === '>' || word.text === '>>' || word.text === '&>') redirect = 'write';
      else if (word.text === '<') redirect = 'read';
      else if (word.text === '<<<') redirect = 'text';
      else if (word.text === '(') {
        close();
        outer.push(cwd);
      } else if (word.text === ')') {
        close();
        cwd = outer.pop() ?? cwd;
      } else if (!['<<', '<<-', '2>&1', '>&'].includes(word.text)) close();
      continue;
    }
    if (redirect) {
      if (redirect !== 'text' && !word.unknown && !/^\/dev\//.test(word.text) && !/^\d+$/.test(word.text)) (redirect === 'write' ? read.writes : read.reads).push(full(word.text));
      redirect = null;
      continue;
    }
    argv.push(word);
  }
  close();
  read.env = [...env];
  return read;
}
