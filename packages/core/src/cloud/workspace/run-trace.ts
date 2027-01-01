/**
 * Which files a cloud run asked for and did not find
 * (docs/system/cloud-automations-prompts.md). Its programs run under `strace`,
 * which writes down each file call that failed; this reads them back. What it
 * reads was written beside the run, so it is untrusted: names to show a person,
 * and nothing else.
 */
import { posix } from 'node:path';

export const STRACE = '/usr/bin/strace';

/**
 * Put in front of a program. `-DD` keeps the program the direct child, with its
 * own signals and exit, and the tracer out of its process group, so ending the
 * group does not cut the trace short; `-A` adds to what a turn's earlier
 * process wrote; `--seccomp-bpf` stops only at file calls.
 */
export const traceArgv = (out: string): string[] => [STRACE, '-DD', '-f', '-qq', '-y', '-Z', '-A', '--seccomp-bpf', '-e', 'trace=%file', '-o', out, '--'];

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', v: '\v', f: '\f', '"': '"', '\\': '\\' };

/** A string as strace prints it: C escapes, with other bytes in octal. */
function unquote(text: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') {
      bytes.push(...Buffer.from(String.fromCodePoint(text.codePointAt(i)!), 'utf8'));
      if (text.codePointAt(i)! > 0xffff) i++;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(text.slice(i + 1, i + 4))?.[0];
    if (octal) {
      bytes.push(parseInt(octal, 8));
      i += octal.length;
    } else {
      bytes.push(...Buffer.from(ESCAPES[text[i + 1] ?? ''] ?? text[i + 1] ?? '', 'utf8'));
      i++;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const MISS = /^(?:\d+\s+)?[a-z0-9_]+\(([^"]*)"((?:[^"\\]|\\.)*)"[^]*\)\s+= -1 ENOENT\b/;
const DIRFD = /(?:AT_FDCWD|\d+)<([^>]*)>,\s*$/;

/** Longer than a call naming two paths of the longest the system takes, every byte escaped. */
const LINE_CHARS_MAX = 40_000;

/** The absolute paths a trace's calls did not find. A relative one with no folder to read it from is left out. */
export function tracedMisses(trace: string): string[] {
  const paths: string[] = [];
  for (const line of trace.split('\n')) {
    // A longer one was written by hand, and would overflow the match below.
    const m = line.length <= LINE_CHARS_MAX && line.includes(' ENOENT') ? MISS.exec(line) : null;
    if (!m) continue;
    const path = unquote(m[2]!);
    const dir = DIRFD.exec(m[1]!)?.[1];
    if (path.startsWith('/')) paths.push(posix.normalize(path));
    else if (path && dir) paths.push(posix.join(unquote(dir), path));
  }
  return paths;
}

/** Folders and names that shells, git, package managers and agents look for on their own. */
const LOOKED_FOR_FOLDERS = new Set(['.git', 'node_modules', '__pycache__', '.cache', '.npm', '.config', '.local', '.claude', '.codex', '.vscode', '.idea', '.devcontainer']);
const LOOKED_FOR_NAMES = new Set(
  (
    '.gitconfig .gitattributes .gitignore .gitmodules package.json package-lock.json pnpm-workspace.yaml tsconfig.json jsconfig.json bunfig.toml .bunfig.toml ' +
    'pyvenv.cfg claude.md claude.local.md agents.md agents.override.md .mcp.json .claude.json connector-downloads .npmrc .yarnrc .yarnrc.yml .netrc .curlrc .ripgreprc .rgignore .ignore .hgrc ' +
    '.bashrc .bash_profile .bash_login .profile .zshrc .zshenv .inputrc .editorconfig .nvmrc .node-version .python-version .tool-versions mise.toml .worktreeinclude'
  ).split(' '),
);

const noise = (rel: string): boolean => {
  const parts = rel.split('/');
  const given = parts.pop()!;
  const name = given.toLowerCase();
  if (parts.some((p) => LOOKED_FOR_FOLDERS.has(p)) || LOOKED_FOR_FOLDERS.has(name) || LOOKED_FOR_NAMES.has(name) || name.endsWith('.pyc')) return true;
  // Claude's copies of its own settings, written beside them; and git's `HEAD`, asked for to see whether a folder is a bare repository.
  return name.startsWith('.claude.json.') || given === 'HEAD';
};

export type MissingInput = {
  /** The Mac's home folder. */
  home: string;
  /** Other names for a folder of it, as `[on the machine, on the Mac]`. */
  aliases?: (readonly [string, string])[];
  /** Files the person approved: one that is not there is not there on the Mac either. */
  listed: readonly string[];
  max: number;
};

/** The paths under the Mac's home the run did not find, in the order it asked. */
export function missingPaths(paths: readonly string[], input: MissingInput): string[] {
  const listed = new Set(input.listed);
  const found = new Set<string>();
  for (const raw of paths) {
    const alias = input.aliases?.find(([from]) => raw === from || raw.startsWith(`${from}/`));
    const path = alias ? `${alias[1]}${raw.slice(alias[0].length)}` : raw;
    if (!path.startsWith(`${input.home}/`) || path.length > 1024 || /[\u0000-\u001f]/.test(path)) continue;
    if (listed.has(path) || noise(path.slice(input.home.length + 1))) continue;
    found.add(path);
    if (found.size >= input.max) break;
  }
  return [...found];
}
