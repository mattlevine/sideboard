/**
 * What source files name: the other files they import, read and write, the
 * environment names, sites and programs they use. Read from the text alone.
 */
import { posix } from 'node:path';
import { PLAIN, type Frame } from './source-frames.js';
import { waysIn, type Ways } from './source-helpers.js';
import { linkSources, searchedDirs } from './source-link.js';
import type { Call, SourceFile, Span } from './source-model.js';
import { spawnLines } from './source-spawns.js';
import { shellCommands } from './shell-words.js';

export interface PathRef {
  /** Full paths this may be, the likelier first: a relative one is tried where the job runs, then beside the file. */
  candidates: string[];
  /** The file that names it. */
  from: string;
  line: number;
  write: boolean;
  /** Loaded as code. */
  import: boolean;
  /** Opened, checked or imported, rather than only spelled like a path. */
  opened: boolean;
}

/** A program the code starts: one command line per way it is reached. */
export interface Spawn {
  from: string;
  line: number;
  /** As a shell would be given it; a word that cannot be told is `"$UNKNOWN"`. */
  command: string;
  /** Where it is started, when the code says; null when it says and it cannot be told. */
  cwd: string | null;
}

export interface SourceFacts {
  paths: PathRef[];
  spawns: Spawn[];
  env: string[];
  hosts: string[];
  programs: string[];
  /** A write or a program whose name is worked out while it runs, in words. */
  unread: string[];
}

const URL_HOST = /https?:\/\/(?:[^/@\s'"`]{0,200}@)?([A-Za-z0-9.-]{1,255})/g;
const EXTENSION = /[\w)\]-]\.[A-Za-z0-9]{1,8}$/;
const WRITERS = new Set(['writeFileSync', 'writeFile', 'appendFileSync', 'appendFile', 'createWriteStream']);
const MOVERS = new Set(['os.replace', 'os.rename', 'os.renames', 'shutil.move', 'shutil.copy', 'shutil.copy2', 'shutil.copyfile', 'renameSync', 'rename', 'copyFileSync', 'copyFile']);
const READERS = new Set(['readFileSync', 'readFile', 'createReadStream', 'existsSync', 'statSync', 'os.path.exists', 'os.path.isfile', 'os.path.getmtime', 'os.path.getsize', 'os.stat']);
/** Calls that take whatever a folder or pattern holds, which is never listed. */
const LISTINGS = new Set(['glob', 'rglob', 'iglob', 'iterdir', 'listdir', 'scandir', 'walk', 'readdir', 'readdirSync', 'globSync']);
const OPEN_MODULES = new Set(['io', 'codecs', 'gzip', 'bz2', 'lzma']);

const where = (file: SourceFile, line: number) => `${posix.basename(file.path)} line ${line}`;
const last = (callee: string) => callee.slice(callee.lastIndexOf('.') + 1);
const bare = (callee: string) => callee.replace(/^(fs\.promises\.|fs\.|child_process\.|fsp\.)/, '');
/** Whether token `at` is reached only by running its file directly, which the job does not. */
export const onlyDirect = (runs: ReadonlySet<string>) => (file: SourceFile, at: number) => file.lang === 'py' && !runs.has(file.path) && file.inMain(at);

/** Whether a text is worth looking for on disk. */
function looksLikePath(value: string): boolean {
  if (!value || value.length > 1024 || /[\n\r\t*?<>|{}]|:\/\//.test(value) || value.startsWith('-')) return false;
  if (value.startsWith('/') || value.startsWith('~/')) return value.length > 1;
  return !/\s/.test(value) && (EXTENSION.test(value) || value.includes('/'));
}

export function pathCandidates(value: string, file: SourceFile): string[] {
  const full = file.expandHome(value);
  if (full.startsWith('/')) return [posix.normalize(full)];
  return [...new Set([posix.resolve(file.where.cwd, full), posix.resolve(posix.dirname(file.path), full)])];
}

function ref(file: SourceFile, value: string, line: number, flags: Partial<PathRef> = {}): PathRef {
  return { candidates: pathCandidates(value, file), from: file.path, line, write: false, import: false, opened: false, ...flags };
}

/** Every text in the file that is spelled like a path, each read at its longest. */
function spelledPaths(file: SourceFile): PathRef[] {
  const out: PathRef[] = [];
  for (let i = 0; i < file.tokens.length; ) {
    const token = file.tokens[i]!;
    const starts = token.kind === 'str' || token.kind === 'name' || (token.kind === 'punct' && token.text === '(');
    const read = starts ? file.expression(i) : null;
    if (read && looksLikePath(read.value)) out.push(ref(file, read.value, token.line));
    i = read ? Math.max(read.next, i + 1) : i + 1;
  }
  return out;
}

/** Where Python looks for a module this file imports, beside what it adds to its path itself. */
function pythonImports(file: SourceFile, searched: readonly string[]): PathRef[] {
  const t = file.tokens;
  const out: PathRef[] = [];
  const dir = posix.dirname(file.path);
  const add = (parts: string[], base: string | null, line: number) => {
    if (!parts.length) return;
    const dirs = base ? [base] : [dir, ...searched, file.where.cwd];
    const rel = parts.join('/');
    out.push({
      ...ref(file, rel, line, { import: true, opened: true }),
      candidates: [...new Set(dirs.flatMap((d) => [posix.join(d, `${rel}.py`), posix.join(d, rel, '__init__.py')]))],
    });
  };
  /** A dotted name at `i`, and where it ends. */
  const dotted = (i: number) => {
    const parts: string[] = [];
    while (t[i]?.kind === 'name' && t[i]!.text !== 'import') {
      parts.push(t[i]!.text);
      i += 1;
      if (t[i]?.text !== '.') break;
      i += 1;
    }
    return { parts, next: i };
  };
  for (let i = 0; i < t.length; i += 1) {
    const prev = t[i - 1];
    if (t[i]!.kind !== 'name' || (prev && prev.kind !== 'nl' && prev.text !== ';' && prev.text !== ':')) continue;
    const line = t[i]!.line;
    if (t[i]!.text === 'import') {
      for (let at = i + 1; ; ) {
        const name = dotted(at);
        add(name.parts, null, line);
        at = t[name.next]?.text === 'as' ? name.next + 2 : name.next;
        if (t[at]?.text !== ',') break;
        at += 1;
      }
    } else if (t[i]!.text === 'from') {
      let at = i + 1;
      let ups = 0;
      for (; t[at]?.text === '.' || t[at]?.text === '...'; at += 1) ups += t[at]!.text.length;
      const module = dotted(at);
      if (t[module.next]?.text !== 'import') continue;
      const base = ups ? posix.resolve(dir, ...Array(ups - 1).fill('..')) : null;
      add(module.parts, base, line);
      // `from package import module` too.
      for (let n = module.next + 1; t[n] && t[n]!.kind !== 'nl'; n += 1) {
        if (t[n]!.kind === 'name' && t[n - 1]!.text !== 'as' && t[n]!.text !== 'as') add([...module.parts, t[n]!.text], base, line);
      }
    }
  }
  return out;
}

function scriptImports(file: SourceFile): PathRef[] {
  const t = file.tokens;
  const dir = posix.dirname(file.path);
  return t.flatMap((token, i) => {
    if (token.kind !== 'str' || !token.text.startsWith('.')) return [];
    const [a, b] = [t[i - 1]?.text, t[i - 2]?.text];
    if (a !== 'from' && a !== 'import' && !(a === '(' && (b === 'require' || b === 'import'))) return [];
    const base = posix.resolve(dir, token.text);
    const endings = ['', '.js', '.mjs', '.cjs', '.ts', '.json', '/index.js', '/index.mjs', '/index.ts'];
    return [{ ...ref(file, token.text, token.line, { import: true, opened: true }), candidates: endings.map((e) => `${base}${e}`) }];
  });
}

function envNames(file: SourceFile): string[] {
  const t = file.tokens;
  const out: string[] = [];
  const at = (i: number) => t[i]?.text ?? '';
  const text = (i: number) => (t[i]?.kind === 'str' ? t[i]!.text : '');
  for (let i = 0; i < t.length; i += 1) {
    const word = t[i]!.kind === 'name' ? t[i]!.text : '';
    if (word === 'environ' && at(i + 1) === '[') out.push(text(i + 2));
    else if (word === 'environ' && at(i + 1) === '.' && ['get', 'pop', 'setdefault'].includes(at(i + 2))) out.push(text(i + 4));
    else if (word === 'getenv' && at(i + 1) === '(') out.push(text(i + 2));
    else if (word === 'process' && at(i + 1) === '.' && at(i + 2) === 'env') {
      if (at(i + 3) === '.' || at(i + 3) === '?.') out.push(at(i + 4));
      else if (at(i + 3) === '[') out.push(text(i + 4));
      // `const { A, B } = process.env`
      else if (at(i - 1) === '=' && at(i - 2) === '}') {
        for (let j = i - 3; j >= 0 && at(j) !== '{'; j -= 1) if (t[j]!.kind === 'name' && at(j - 1) !== ':') out.push(at(j));
      }
    }
  }
  return out.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
}

/** The sites named in the file's strings, only where the whole name is written out. */
export function hostsIn(file: SourceFile): string[] {
  const out: string[] = [];
  for (const token of file.tokens) {
    for (const [n, piece] of (token.pieces ?? []).entries()) {
      if (!('text' in piece)) continue;
      for (const match of piece.text.matchAll(URL_HOST)) {
        const cut = match.index + match[0].length === piece.text.length && n < token.pieces!.length - 1;
        if (!cut) out.push(match[1]!.toLowerCase().replace(/\.+$/, ''));
      }
    }
  }
  return out;
}

const writesMode = (mode: string | null) => mode !== null && /[wax+]/.test(mode);

/** The mode an `open` call gives, or null when it is worked out while it runs. */
function modeOf(file: SourceFile, call: Call, place: number): string | null {
  const arg = call.args.find((a) => a.keyword === 'mode') ?? call.args.filter((a) => !a.keyword)[place];
  if (!arg) return 'r';
  return file.text(arg);
}

/** `runs`: the files the job starts itself, whose own `__main__` happens. */
export function readSources(files: readonly SourceFile[], runs?: ReadonlySet<string>): SourceFacts {
  const facts: SourceFacts = { paths: [], spawns: [], env: [], hosts: [], programs: [], unread: [] };
  linkSources(files);
  const searched = searchedDirs(files, (file, line) => facts.unread.push(`${where(file, line)} adds a folder to Python’s path that is worked out while it runs`));
  const never = runs ? onlyDirect(runs) : () => false;
  const ways = waysIn(files, never);

  /** `value` under every way the call is reached; `unread` where one cannot be told. */
  const each = (file: SourceFile, at: number, line: number, value: (frame: Frame) => string | null, found: (value: string, line: number) => void, unread: string) => {
    const plain = value(PLAIN);
    const whole = (told: string | null): told is string => Boolean(told) && !told!.includes('"$UNKNOWN"');
    if (whole(plain)) return found(plain, line);
    const reached: Ways | null = ways(file, at);
    if (!reached) return plain ? found(plain, line) : void facts.unread.push(`${where(file, line)} ${unread}`);
    for (const frame of reached.frames) {
      const told = value(frame);
      // What nothing calls is not said to be missing.
      if (told && (whole(told) || !reached.dead)) found(told, frame.site && frame.site.file === file.path ? frame.site.line : line);
      else if (!reached.dead) facts.unread.push(`${frame.site ? `${posix.basename(frame.site.file)} line ${frame.site.line}` : where(file, line)} ${unread}`);
    }
  };

  const opened = (file: SourceFile, span: Span | null | undefined, line: number, write: boolean) => {
    if (!span) return;
    each(
      file,
      span.from,
      line,
      (frame) => file.text(span, frame) || null,
      (value, at) => facts.paths.push(ref(file, value, at, { write, opened: true })),
      `${write ? 'writes' : 'opens'} a file whose name is worked out while it runs`,
    );
  };

  for (const file of files) {
    facts.paths.push(...spelledPaths(file), ...(file.lang === 'py' ? pythonImports(file, searched) : scriptImports(file)));
    facts.env.push(...envNames(file));
    facts.hosts.push(...hostsIn(file));
    const spawns = spawnLines(file);
    for (const call of file.calls) {
      const name = bare(call.callee);
      const method = last(call.callee);
      const receiver = call.receiver ? file.tokens[call.receiver.from]!.text : '';
      if (method === 'open') {
        if (call.callee === 'open' || OPEN_MODULES.has(receiver)) opened(file, call.args[0], call.line, writesMode(modeOf(file, call, 1)));
        else if (call.receiver && receiver !== 'os') opened(file, call.receiver, call.line, writesMode(modeOf(file, call, 0)));
      } else if (method === 'write_text' || method === 'write_bytes') opened(file, call.receiver, call.line, true);
      else if (method === 'read_text' || method === 'read_bytes') opened(file, call.receiver, call.line, false);
      else if (method === 'exists' && call.receiver && !call.args.length) opened(file, call.receiver, call.line, false);
      else if (WRITERS.has(name)) opened(file, call.args[0], call.line, true);
      else if (MOVERS.has(call.callee) || MOVERS.has(name)) opened(file, call.args[1], call.line, true);
      else if (READERS.has(name)) opened(file, call.args[0], call.line, false);
      else if (name === 'sqlite3.connect') opened(file, call.args[0], call.line, true);
      const spawn = spawns(call);
      if (spawn && !never(file, call.at)) {
        if (spawn.program) each(file, call.at, call.line, spawn.command, (program) => facts.programs.push(program), 'looks for a program chosen while it runs');
        else {
          each(
            file,
            call.at,
            call.line,
            spawn.command,
            (command) => facts.spawns.push({ from: file.path, line: call.line, command, cwd: spawn.cwd }),
            'runs a command built while it runs',
          );
        }
      }
      if (LISTINGS.has(method)) facts.unread.push(`${where(file, call.line)} reads whatever a folder holds`);
    }
  }

  facts.env = [...new Set(facts.env)];
  facts.hosts = [...new Set(facts.hosts)];
  facts.programs = [...new Set([...facts.programs, ...facts.spawns.flatMap((s) => shellCommands(s.command, { home: files[0]!.where.home, cwd: s.cwd ?? files[0]!.where.cwd }).commands.map((c) => c.argv[0]!))])];
  facts.spawns = [...new Map(facts.spawns.map((s) => [`${s.from}\n${s.cwd}\n${s.command}`, s])).values()];
  facts.unread = [...new Set(facts.unread)];
  return facts;
}
