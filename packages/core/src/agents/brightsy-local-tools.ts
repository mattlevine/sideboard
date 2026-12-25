/**
 * The file and shell tools Sideboard runs for a Brightsy turn. Brightsy's
 * agent runs on its server, so anything that touches the checkout runs here.
 *
 * Names and arguments match Claude Code's (`Read`, `Edit`, `Bash`, …), so the
 * chat's tool cards, diffs, and activity line need nothing new. Whether a call
 * may run is decided first, in brightsy-permission.ts.
 */
import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, readlink, realpath, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrightsyToolDefinition } from './brightsy-protocol.js';

const READ_DEFAULT_LINES = 400;
const READ_MAX_LINES = 2_000;
const READ_MAX_LINE_CHARS = 2_000;
const READ_MAX_FILE_BYTES = 8_000_000;
const IMAGE_MAX_BYTES = 4_000_000;
const MAX_MATCHES = 200;
const MAX_WALK_FILES = 20_000;
const COMMAND_OUTPUT_MAX_CHARS = 30_000;
const COMMAND_DEFAULT_TIMEOUT_MS = 120_000;
const COMMAND_MAX_TIMEOUT_MS = 600_000;

export type BrightsyToolOutcome = {
  content: string;
  isError?: boolean;
  /** Data URLs the model should see; sent after the tool results. */
  images?: string[];
};

function fn(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
): BrightsyToolDefinition {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const bool = (description: string) => ({ type: 'boolean', description });

export const BRIGHTSY_READ_TOOLS: BrightsyToolDefinition[] = [
  fn('Read', `Read a file in the local checkout. Returns numbered lines (${READ_DEFAULT_LINES} by default); pass offset and limit for more. PNG, JPG, GIF and WebP files are shown to you as images.`, {
    file_path: str('Absolute path, or relative to the workspace.'),
    offset: num('1-based first line.'),
    limit: num(`Lines to return, at most ${READ_MAX_LINES}.`),
  }, ['file_path']),
  fn('Glob', 'List files in the local checkout matching a glob such as src/**/*.ts. Skips .git and node_modules.', {
    pattern: str('Glob pattern.'),
    path: str('Directory to search. Default: the workspace.'),
  }, ['pattern']),
  fn('Grep', 'Search file contents in the local checkout with a regular expression. Returns file:line:text.', {
    pattern: str('Regular expression.'),
    path: str('File or directory to search. Default: the workspace.'),
    glob: str('Only files matching this glob, such as *.ts.'),
    case_insensitive: bool('Default false.'),
  }, ['pattern']),
];

export const BRIGHTSY_WRITE_TOOLS: BrightsyToolDefinition[] = [
  fn('Edit', 'Replace an exact snippet in a file. old_string must match once, including whitespace, unless replace_all is set. Read the file first.', {
    file_path: str('File to edit.'),
    old_string: str('Exact text to replace.'),
    new_string: str('Replacement. Empty deletes the match.'),
    replace_all: bool('Replace every occurrence.'),
  }, ['file_path', 'old_string', 'new_string']),
  fn('Write', 'Create a file or replace all of its contents. Use Edit for partial changes.', {
    file_path: str('File to write.'),
    content: str('Full file contents.'),
  }, ['file_path', 'content']),
  fn('Bash', 'Run a shell command in the workspace and return its output. The command is killed at the timeout; start long jobs as your instructions describe.', {
    command: str('Shell command.'),
    description: str('A few words on what it does.'),
    timeout: num(`Milliseconds. Default ${COMMAND_DEFAULT_TIMEOUT_MS}, at most ${COMMAND_MAX_TIMEOUT_MS}.`),
  }, ['command']),
];

export const BRIGHTSY_LOCAL_TOOL_NAMES = new Set(
  [...BRIGHTSY_READ_TOOLS, ...BRIGHTSY_WRITE_TOOLS].map((t) => t.function.name),
);

export type ResolvedToolPath = { abs: string; inside: boolean };

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function expandHome(input: string): string {
  if (input === '~') return homedir();
  return input.startsWith('~/') ? join(homedir(), input.slice(2)) : input;
}

/** Where a path really lands, following links — including a link to a file not yet there. */
async function followLinks(abs: string, depth = 0): Promise<string> {
  try {
    return await realpath(abs);
  } catch {
    if (depth > 32) return abs;
    try {
      if ((await lstat(abs)).isSymbolicLink()) {
        return followLinks(resolve(dirname(abs), await readlink(abs)), depth + 1);
      }
    } catch {
      // Missing: resolve the parent and keep this name.
    }
    const parent = dirname(abs);
    return parent === abs ? abs : join(await followLinks(parent, depth + 1), basename(abs));
  }
}

export async function resolveToolPath(cwd: string, input: string): Promise<ResolvedToolPath> {
  const root = await followLinks(resolve(cwd));
  const abs = await followLinks(resolve(root, expandHome(input)));
  return { abs, inside: isWithin(root, abs) };
}

const SENSITIVE_NAMES = new Set([
  '.env', '.envrc', '.npmrc', '.netrc', '.pgpass', '.pypirc',
  'credentials.json', 'secrets.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
]);

/** Files that usually hold keys. Their contents would go to Brightsy's servers. */
export function isCredentialPath(path: string): boolean {
  // A remote URL in git's config can carry a token.
  if (/(^|[\\/])\.git[\\/]config(\.worktree)?$/i.test(path)) return true;
  const name = basename(path).toLowerCase();
  if (/^\.env\.(example|sample|template)$/.test(name)) return false;
  return SENSITIVE_NAMES.has(name) || name.startsWith('.env.') || /\.(pem|p12|pfx|key)$/.test(name);
}

const fail = (content: string): BrightsyToolOutcome => ({ content, isError: true });

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};

async function readTool(cwd: string, args: Record<string, unknown>): Promise<BrightsyToolOutcome> {
  const { abs } = await resolveToolPath(cwd, String(args.file_path ?? ''));
  const info = await stat(abs);
  if (!info.isFile()) return fail('Not a file. Use Glob to list a directory.');
  const image = IMAGE_TYPES[abs.split('.').pop()?.toLowerCase() ?? ''];
  if (image) {
    if (info.size > IMAGE_MAX_BYTES) return fail(`Image is ${info.size} bytes; too large to show.`);
    const data = (await readFile(abs)).toString('base64');
    return { content: `Image file ${basename(abs)}. The image follows.`, images: [`data:${image};base64,${data}`] };
  }
  if (info.size > READ_MAX_FILE_BYTES) {
    return fail(`File is ${info.size} bytes. Use Grep, or Bash to read a slice.`);
  }
  const buffer = await readFile(abs);
  if (buffer.subarray(0, 8_000).includes(0)) return fail('File looks binary.');
  const lines = buffer.toString('utf8').split('\n');
  const start = Math.max(1, Math.floor(Number(args.offset) || 1));
  const limit = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(Number(args.limit) || READ_DEFAULT_LINES)));
  const slice = lines.slice(start - 1, start - 1 + limit);
  const body = slice
    .map((line, i) => `${start + i}\t${line.length > READ_MAX_LINE_CHARS ? `${line.slice(0, READ_MAX_LINE_CHARS)}…` : line}`)
    .join('\n');
  const end = start - 1 + slice.length;
  const more = end < lines.length ? `\n…(${lines.length - end} more lines; continue with offset=${end + 1})` : '';
  return { content: body + more };
}

async function writeTool(cwd: string, args: Record<string, unknown>): Promise<BrightsyToolOutcome> {
  if (typeof args.content !== 'string') return fail('content is required.');
  const { abs } = await resolveToolPath(cwd, String(args.file_path ?? ''));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, args.content);
  return { content: `Wrote ${args.content.length} characters to ${args.file_path}.` };
}

async function editTool(cwd: string, args: Record<string, unknown>): Promise<BrightsyToolOutcome> {
  const { abs } = await resolveToolPath(cwd, String(args.file_path ?? ''));
  const before = typeof args.old_string === 'string' ? args.old_string : '';
  const after = typeof args.new_string === 'string' ? args.new_string : null;
  if (!before) return fail('old_string is required. Use Write to create a file.');
  if (after === null) return fail('new_string is required.');
  const text = await readFile(abs, 'utf8');
  const count = text.split(before).length - 1;
  if (count === 0) return fail('old_string was not found. Read the file and match it exactly.');
  if (count > 1 && args.replace_all !== true) {
    return fail(`old_string matches ${count} times. Add surrounding context, or set replace_all.`);
  }
  // Split/join: `$` in the replacement is text, not a pattern.
  await writeFile(abs, text.split(before).join(after));
  return { content: `Edited ${args.file_path} (${count} replacement${count === 1 ? '' : 's'}).` };
}

/** `*`, `**`, `?` and `{a,b}`. A pattern with no `/` matches the file name. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      braces++;
      out += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      out += ')';
    } else if (c === ',' && braces > 0) out += '|';
    else out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`${glob.includes('/') ? '^' : '(?:^|/)'}${out}$`);
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.context']);

async function walk(dir: string, out: string[]): Promise<void> {
  if (out.length >= MAX_WALK_FILES) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    // Links are listed, never followed.
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(full, out);
    } else if (entry.isFile() && out.length < MAX_WALK_FILES) out.push(full);
  }
}

async function globTool(cwd: string, args: Record<string, unknown>): Promise<BrightsyToolOutcome> {
  const pattern = String(args.pattern ?? '');
  if (!pattern) return fail('pattern is required.');
  const { abs } = await resolveToolPath(cwd, String(args.path ?? '.'));
  const files: string[] = [];
  await walk(abs, files);
  const match = globToRegExp(pattern);
  const found = files.map((f) => relative(abs, f)).filter((f) => match.test(f)).sort();
  if (found.length === 0) return { content: 'No files matched.' };
  const more = found.length > MAX_MATCHES ? `\n…(${found.length - MAX_MATCHES} more)` : '';
  return { content: found.slice(0, MAX_MATCHES).join('\n') + more };
}

async function grepTool(cwd: string, args: Record<string, unknown>): Promise<BrightsyToolOutcome> {
  const pattern = String(args.pattern ?? '');
  if (!pattern) return fail('pattern is required.');
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, args.case_insensitive === true ? 'i' : '');
  } catch (err) {
    return fail(`Invalid regular expression: ${(err as Error).message}`);
  }
  const { abs } = await resolveToolPath(cwd, String(args.path ?? '.'));
  const info = await stat(abs);
  const files: string[] = info.isFile() ? [abs] : [];
  if (!info.isFile()) await walk(abs, files);
  const only = typeof args.glob === 'string' && args.glob ? globToRegExp(args.glob) : null;
  const root = info.isFile() ? dirname(abs) : abs;
  const matches: string[] = [];
  for (const file of files) {
    if (matches.length >= MAX_MATCHES) break;
    const name = relative(root, file);
    if (only && !only.test(name)) continue;
    // A search of a directory never opens a credential file; naming one asks first.
    if (!info.isFile() && isCredentialPath(file)) continue;
    const size = (await stat(file).catch(() => null))?.size ?? Infinity;
    if (size > 1_000_000) continue;
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text.slice(0, 8_000).includes('\0')) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
      if (regex.test(lines[i]!)) matches.push(`${name}:${i + 1}:${lines[i]!.slice(0, 300)}`);
    }
  }
  return { content: matches.join('\n') || 'No matches.' };
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Keep the start and the end: the failure is usually at the end. */
function joinOutput(head: string, tail: string, dropped: number): string {
  return dropped > 0 ? `${head}\n…[${dropped} characters omitted]…\n${tail}` : head + tail;
}

/** PATH without relative entries or ones inside the workspace. */
function outsidePath(path: string, cwd: string): string {
  const root = resolve(cwd);
  const kept = path
    .split(delimiter)
    .filter((dir) => isAbsolute(dir) && !isWithin(root, resolve(dir)))
    .join(delimiter);
  // An empty PATH would search the current directory.
  return kept || '/usr/bin:/bin';
}

export function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrightsyToolOutcome> {
  return new Promise((done) => {
    if (signal?.aborted) return done(fail('Stopped before the command ran.'));
    const env = { ...process.env };
    // The runner may be Electron running as Node; the command must not inherit that.
    delete env.ELECTRON_RUN_AS_NODE;
    // A command that runs unasked (`ls`) must not resolve to a file the model wrote.
    if (env.PATH) env.PATH = outsidePath(env.PATH, cwd);
    // Nor should reading with git refresh the index, which runs its hook.
    env.GIT_OPTIONAL_LOCKS = '0';
    const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    // Own process group, so a timeout or Stop takes everything the command started.
    const child = spawn(shell, ['-c', command], { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const half = COMMAND_OUTPUT_MAX_CHARS / 2;
    let head = '';
    let tail = '';
    let dropped = 0;
    let note = '';
    let settled = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const append = (chunk: Buffer) => {
      let text = chunk.toString('utf8');
      if (head.length < half) {
        const take = text.slice(0, half - head.length);
        head += take;
        text = text.slice(take.length);
      }
      tail += text;
      if (tail.length > half) {
        dropped += tail.length - half;
        tail = tail.slice(-half);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const stop = (why: string) => {
      note = why;
      killGroup(child.pid);
    };
    const onAbort = () => stop('Stopped by the user.');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stop(`Killed after ${timeoutMs} ms.`), timeoutMs);
    const finish = (code: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener('abort', onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      const output = joinOutput(head, tail, dropped).trimEnd();
      const status = error ?? note ?? '';
      const exit = status || (code === 0 ? '' : `Exit code ${code ?? 'unknown'}.`);
      done({
        content: [output || '(no output)', exit].filter(Boolean).join('\n'),
        ...(error || note || code !== 0 ? { isError: true } : {}),
      });
    };
    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
    // A background child can hold the pipes open after the shell has exited.
    child.on('exit', (code) => {
      drain = setTimeout(() => finish(code), 500);
    });
  });
}

/** Run a local tool. The caller has already decided it is allowed. */
export async function executeBrightsyLocalTool(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BrightsyToolOutcome> {
  try {
    if (name === 'Read') return await readTool(cwd, args);
    if (name === 'Write') return await writeTool(cwd, args);
    if (name === 'Edit') return await editTool(cwd, args);
    if (name === 'Glob') return await globTool(cwd, args);
    if (name === 'Grep') return await grepTool(cwd, args);
    if (name === 'Bash') {
      const command = String(args.command ?? '').trim();
      if (!command) return fail('command is required.');
      const timeout = Math.min(COMMAND_MAX_TIMEOUT_MS, Math.max(1_000, Number(args.timeout) || COMMAND_DEFAULT_TIMEOUT_MS));
      return await runShellCommand(cwd, command, timeout, signal);
    }
    return fail(`Unknown tool: ${name}`);
  } catch (err) {
    return fail((err as Error).message);
  }
}
