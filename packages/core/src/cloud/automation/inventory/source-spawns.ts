/**
 * The programs source code starts, each as the command line a shell would be
 * given, so they are read the way a command in a shell script is.
 */
import type { Frame } from './source-frames.js';
import type { Call, SourceFile, Span } from './source-model.js';

export interface SpawnCall {
  /** The command line under one way of reaching the call; null when none of it can be told. */
  command: (frame: Frame) => string | null;
  cwd: string | null;
  /** It only asks where a program is. */
  program: boolean;
}

/** Python calls whose first argument is a command, by the name they have in their module. */
const PYTHON = new Set(['subprocess.run', 'subprocess.Popen', 'subprocess.check_output', 'subprocess.check_call', 'subprocess.call', 'subprocess.getoutput', 'subprocess.getstatusoutput', 'os.system', 'os.popen']);
/** JavaScript calls that take a program and its arguments apart. */
const SPLIT = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);

/** A word that cannot be told, as a shell reads one: a substitution, which names no variable. */
export const UNTOLD = '"$(…)"';

const quoted = (word: string | null): string => (word === null ? UNTOLD : /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** `sp.run` and `run` as what they are imported from. */
function pythonNames(file: SourceFile): (callee: string) => string {
  const t = file.tokens;
  const modules = new Map<string, string>();
  const members = new Map<string, string>();
  for (let i = 0; i < t.length; i += 1) {
    const [word, module] = [t[i]!.text, t[i + 1]?.text ?? ''];
    // `import os, subprocess as sp`
    if ((word === 'subprocess' || word === 'os') && module === 'as' && ['import', ','].includes(t[i - 1]?.text ?? '')) modules.set(t[i + 2]!.text, word);
    if (word !== 'from' || (module !== 'subprocess' && module !== 'os') || t[i + 2]?.text !== 'import') continue;
    for (let n = i + 3; t[n] && t[n]!.kind !== 'nl'; n += 1) {
      if (t[n]!.kind === 'name' && t[n]!.text !== 'as' && t[n - 1]!.text !== 'as') members.set(t[n + 1]?.text === 'as' ? t[n + 2]!.text : t[n]!.text, `${module}.${t[n]!.text}`);
    }
  }
  return (callee) => {
    const [head, ...rest] = callee.split('.');
    return members.get(callee) ?? (modules.has(head!) ? [modules.get(head!), ...rest].join('.') : callee);
  };
}

/** One word of an argument list, or null. */
function word(file: SourceFile, span: Span, frame: Frame): string | null {
  const [first, third] = [file.tokens[span.from]!.text, file.tokens[span.from + 2]?.text];
  if (span.to === span.from + 3 && first === 'sys' && third === 'executable') return 'python3';
  if (span.to === span.from + 3 && first === 'process' && third === 'execPath') return 'node';
  return file.text(span, frame);
}

function words(file: SourceFile, span: Span, frame: Frame): string[] | null {
  const list = file.containerAt(span, frame);
  return list && list.file.tokens[list.open]!.text !== '{' ? list.file.items(list.open).map((s) => quoted(word(list.file, s, list.frame))) : null;
}

export function spawnLines(file: SourceFile): (call: Call) => SpawnCall | null {
  const named = file.lang === 'py' ? pythonNames(file) : null;
  return (call) => {
    const positional = call.args.filter((a) => !a.keyword);
    const first = positional[0];
    if (!first) return null;
    const method = call.callee.slice(call.callee.lastIndexOf('.') + 1);
    const given = (span: Span | undefined): string | null => {
      if (!span) return null;
      const read = file.text(span);
      return read === null ? null : file.expandHome(read);
    };
    if (named) {
      const name = named(call.callee);
      if (name === 'shutil.which') return { program: true, cwd: null, command: (frame) => file.text(first, frame) };
      if (name === 'runpy.run_path') return { program: false, cwd: null, command: (frame) => `python3 ${quoted(file.text(first, frame))}` };
      if (!PYTHON.has(name)) return null;
      const at = call.args.find((a) => a.keyword === 'cwd');
      return { program: false, cwd: at ? given(at) : file.where.cwd, command: (frame) => words(file, first, frame)?.join(' ') ?? file.text(first, frame) };
    }
    const receiver = call.receiver ? file.tokens[call.receiver.from]!.text : '';
    const shell = method === 'execSync' || (method === 'exec' && (!receiver || receiver === 'child_process'));
    if (!shell && !SPLIT.has(method) && method !== 'fork') return null;
    // `{ cwd: … }` among the arguments.
    let cwd: string | null = file.where.cwd;
    for (const arg of positional.slice(1)) {
      const options = file.tokens[arg.from]?.text === '{' ? file.entries(arg.from).find((e) => e.key === 'cwd') : undefined;
      if (options) cwd = given(options.value);
    }
    if (shell) return { program: false, cwd, command: (frame) => file.text(first, frame) };
    const rest = positional[1];
    return {
      program: false,
      cwd,
      command: (frame) => {
        const program = method === 'fork' ? 'node' : word(file, first, frame);
        if (program === null) return null;
        const script = method === 'fork' ? [quoted(word(file, first, frame))] : [];
        const list = rest && file.tokens[rest.from]!.text !== '{' ? (words(file, rest, frame) ?? [UNTOLD]) : [];
        return [quoted(program), ...script, ...list].join(' ');
      },
    };
  };
}
