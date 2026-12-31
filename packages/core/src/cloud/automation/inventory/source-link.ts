/**
 * What each file's imports name among the files read with it, so a value
 * written in one is known in another. Only those files: nothing more is opened.
 */
import { posix } from 'node:path';
import type { Link, SourceFile } from './source-model.js';

/** Folders the code adds to Python's path; `unknown` gets the calls whose folder cannot be told. */
export function searchedDirs(files: readonly SourceFile[], unknown: (file: SourceFile, line: number) => void = () => {}): string[] {
  const out: string[] = [];
  for (const file of files) {
    for (const call of file.calls) {
      if (!/^sys\.path\.(insert|append)$/.test(call.callee)) continue;
      const arg = call.args[call.callee.endsWith('insert') ? 1 : 0];
      const dir = arg ? file.text(arg) : null;
      if (dir === null) unknown(file, call.line);
      else out.push(posix.resolve(file.where.cwd, dir));
    }
  }
  return out;
}

const JS_ENDINGS = ['', '.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.mjs', '/index.ts'];

function pythonLinks(file: SourceFile, find: (parts: string[], base: string | null) => SourceFile | null): Map<string, Link> {
  const t = file.tokens;
  const out = new Map<string, Link>();
  const dir = posix.dirname(file.path);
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
    if (t[i]!.text === 'import') {
      for (let at = i + 1; ; ) {
        const name = dotted(at);
        const alias = t[name.next]?.text === 'as' ? t[name.next + 1]?.text : undefined;
        const module = find(name.parts, null);
        if (module && (alias || name.parts.length === 1)) out.set(alias ?? name.parts[0]!, { file: module, member: null });
        at = alias ? name.next + 2 : name.next;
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
      const source = find(module.parts, base);
      for (let n = module.next + 1; t[n] && t[n]!.kind !== 'nl' && t[n]!.text !== ';'; n += 1) {
        if (t[n]!.kind !== 'name' || t[n - 1]!.text === 'as' || t[n]!.text === 'as') continue;
        const member = t[n]!.text;
        const local = t[n + 1]?.text === 'as' ? t[n + 2]!.text : member;
        const sub = find([...module.parts, member], base);
        if (sub) out.set(local, { file: sub, member: null });
        else if (source) out.set(local, { file: source, member });
      }
    }
  }
  return out;
}

function scriptLinks(file: SourceFile, find: (spec: string) => SourceFile | null): Map<string, Link> {
  const t = file.tokens;
  const out = new Map<string, Link>();
  /** Names in `{ a, b as c }` or `{ a, b: c }` starting at `open`. */
  const bind = (open: number, module: SourceFile) => {
    for (const item of file.items(open)) {
      const member = t[item.from]!.text;
      const local = item.to > item.from + 2 ? t[item.from + 2]!.text : member;
      out.set(local, { file: module, member });
    }
  };
  for (let i = 0; i < t.length; i += 1) {
    const token = t[i]!;
    if (token.kind !== 'str' || !token.text.startsWith('.')) continue;
    const module = find(token.text);
    if (!module) continue;
    const before = t[i - 1]?.text;
    if (before === 'from') {
      if (t[i - 2]?.text === '}') bind(file.pairOf(i - 2), module);
      else if (t[i - 3]?.text === 'as') out.set(t[i - 2]!.text, { file: module, member: null });
    } else if (before === '(' && (t[i - 2]?.text === 'require' || t[i - 2]?.text === 'import')) {
      let at = i - 3;
      if (t[at]?.text === 'await') at -= 1;
      if (t[at]?.text !== '=') continue;
      if (t[at - 1]?.text === '}') bind(file.pairOf(at - 1), module);
      else if (t[at - 1]?.kind === 'name') out.set(t[at - 1]!.text, { file: module, member: null });
    }
  }
  return out;
}

export function linkSources(files: readonly SourceFile[]): void {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const first = (paths: string[]) => paths.map((p) => byPath.get(p)).find(Boolean) ?? null;
  const searched = searchedDirs(files);
  for (const file of files) {
    const dir = posix.dirname(file.path);
    file.link(
      file.lang === 'py'
        ? pythonLinks(file, (parts, base) => {
            if (!parts.length) return null;
            const rel = parts.join('/');
            return first((base ? [base] : [dir, ...searched, file.where.cwd]).flatMap((d) => [posix.join(d, `${rel}.py`), posix.join(d, rel, '__init__.py')]));
          })
        : scriptLinks(file, (spec) => first(JS_ENDINGS.map((e) => `${posix.resolve(dir, spec)}${e}`))),
    );
  }
}
