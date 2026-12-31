/**
 * A shell command line, as the inventory reads it: which programs it starts,
 * where each is run from, and the files it names. Nothing is run. Expanded are
 * the home folder, a script's own folder as it is usually written, and names the
 * same text gave a value; a word that holds anything else is left out.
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
  /** Commands that start a script whose name could not be told. */
  blind: string[];
}

/** `$(dirname "$0")`, with `cd … && pwd` around it or not, and `${0%/*}`. */
const SELF = String.raw`(?:\$0|\$\{0\}|\$\{BASH_SOURCE(?:\[0\])?\}|\$BASH_SOURCE)`;
const DIRNAME = String.raw`\$\(\s*dirname\s+(?:--\s+)?"?(?:\$\(\s*(?:readlink\s+-f|realpath)\s+"?${SELF}"?\s*\)|${SELF})"?\s*\)`;
const OWN_DIR = new RegExp(
  String.raw`^(?:\$\(\s*cd\s+(?:--\s+)?"?${DIRNAME}"?\s*(?:>\s*\/dev\/null(?:\s+2>&1)?\s*)?(?:&&|;)\s*pwd(?:\s+-P)?\s*\)|${DIRNAME}|\$\{(?:0|BASH_SOURCE(?:\[0\])?)%\/\*\})`,
);
const OWN_FILE = new RegExp(`^${SELF}(?![\\w{])`);

interface Word {
  text: string;
  /** An operator such as `&&`, `|` or `>`, never one that was quoted. */
  op: boolean;
  unknown: boolean;
}

const OPERATORS = ['&&', '||', ';;', '>>', '<<<', '<<-', '<<', '2>&1', '&>', '>&', ';', '|', '&', '>', '<', '(', ')', '\n'];

function words(line: string, home: string, env: Set<string>, script: string | undefined): Word[] {
  const out: Word[] = [];
  let text = '';
  let has = false;
  let unknown = false;
  /** What this text gave a name, in the order it did. */
  const vars = new Map<string, string>();
  const assigns = (): boolean => {
    const before = out[out.length - 1];
    return !before || before.op || ['export', 'local', 'readonly', 'declare'].includes(before.text);
  };
  const end = () => {
    const given = has && assigns() ? /^([A-Za-z_]\w*)=/.exec(text) : null;
    if (given) {
      if (unknown) vars.delete(given[1]!);
      else vars.set(given[1]!, text.slice(given[0].length));
    }
    if (has) out.push({ text, op: false, unknown });
    text = '';
    has = false;
    unknown = false;
  };
  const variable = (at: number): number => {
    const rest = line.slice(at, at + 400);
    const own = script ? OWN_DIR.exec(rest) : null;
    if (own) {
      text += posix.dirname(script!);
      return at + own[0].length;
    }
    const self = script ? OWN_FILE.exec(rest) : null;
    if (self) {
      text += script;
      return at + self[0].length;
    }
    const named = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/.exec(rest);
    const had = named ? vars.get(named[1] ?? named[2]!) : undefined;
    if (had !== undefined) {
      text += had;
      return at + named![0].length;
    }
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

/** Programs whose first argument is the script they run. */
const RUNS_SCRIPT = /^(python[\d.]*|node|bash|sh|zsh|tsx|ts-node|deno|bun|ruby|perl|source|\.)$/;
const SCRIPT_FILE = /\.(py|sh|bash|zsh|[cm]?[jt]s|rb|pl)$/i;

/** `script`: the shell script the text is in, so `$0` is known. */
export function shellCommands(line: string, where: Where, script?: string, depth = 0): ShellRead {
  const read: ShellRead = { commands: [], reads: [], writes: [], env: [], partial: false, blind: [] };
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
    const name = posix.basename(program.text);
    // What runs is in a word that cannot be told.
    const target = RUNS_SCRIPT.test(name) ? rest.slice(1).find((w) => !w.text.startsWith('-')) : undefined;
    if ((target?.unknown && !rest.slice(1).some((w) => w.text === '-c' || w.text === '-m')) || (program.unknown && rest.some((w) => SCRIPT_FILE.test(w.text)))) {
      // The program and the script only: the rest of the line may hold a key.
      const script = target ?? rest.find((w) => SCRIPT_FILE.test(w.text));
      read.blind.push(`${program.text} ${script?.text ?? ''}`.slice(0, 120));
    }
    if (program.unknown) return;
    // `bash -c '…'` is the commands inside it.
    const flag = SHELLS.test(name) ? rest.findIndex((w) => /^-[a-z]*c$/.test(w.text)) : -1;
    if (flag > 0 && rest[flag + 1] && depth < 3) {
      const inner = shellCommands(rest[flag + 1]!.text, { home: where.home, cwd }, script, depth + 1);
      read.commands.push(...inner.commands);
      read.reads.push(...inner.reads);
      read.writes.push(...inner.writes);
      for (const v of inner.env) env.add(v);
      read.blind.push(...inner.blind);
      read.partial ||= inner.partial;
      return;
    }
    read.commands.push({ argv: rest.map((w) => w.text), cwd });
    if (program.text.includes('/')) read.reads.push(full(program.text));
    if (NAMES_ONLY.has(name)) return;
    const files = rest.slice(1).filter((w) => !w.unknown && looksLikeFile(w.text));
    const copy = COPIES.has(name) && files.length > 1 ? files.pop() : null;
    if (copy) read.writes.push(full(copy.text));
    for (const word of files) (name === 'tee' ? read.writes : read.reads).push(full(word.text));
  };
  for (const word of words(line, where.home, env, script)) {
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
