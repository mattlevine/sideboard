/**
 * Taking what a cloud run uses (run-uses.ts), and the files that go with it.
 * The Mac, the cloud host and the run's workspace ask the same. No disk access:
 * the Mac's own checks of the files it reads are in named-files.ts.
 */
import { isAbsolute, posix } from 'node:path';
import { canonicalJson } from '../encoding.js';
import { exclusiveCredentialNames, CLOUD_HARNESS_IDS, isCloudHarnessId } from '../harnesses.js';
import { GITHUB_DOMAINS, VENDOR_HOSTS } from '../workspace/wire.js';
import { checkLimits, CLOUD_KEY_FOR, CLOUD_TIMEOUT_MAX_MINUTES, SOURCE_BYTES_MAX, STATE_BYTES_MAX } from './grant.js';
import { namedPathProblem, stateNameProblem } from './named-files.js';
import { secretPathProblem } from './secret-paths.js';
import {
  connectionsOf,
  readsData,
  RUN_FILES_MAX,
  RUN_HOSTS_MAX,
  RUN_MCP_MAX,
  RUN_PROJECT_KEYS_MAX,
  RUN_QUERIES_CHARS,
  RUN_QUERIES_MAX,
  RUN_QUERY_CHARS,
  RUN_TOOLS_MAX,
  type RunCommand,
  type RunNetwork,
  type RunPostTarget,
  type RunQuery,
  type RunUses,
} from './run-uses.js';
import { stateFileProblem } from './state-file-rule.js';
import type { AutomationFile, AutomationLimits } from './types.js';

const COMMAND_MAX_CHARS = 4096;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const TOOL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const MCP = /^[A-Za-z0-9._:-]{1,128}$/;
const CHAT = /^[^\s\u0000-\u001f]{1,200}$/;
/** Characters a screen hides or reorders. A query is shown to the person, so it holds none; tabs and line ends stay. */
const UNSEEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;
/** A public name: labels, then a top-level one that is not a number, so no address. */
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/**
 * Never listed: names of a private network, GitHub (the app's proxy), a
 * connection's vendor (the host, with limits) and the agents' own vendors.
 */
const PRIVATE_SUFFIXES = ['local', 'localhost', 'internal', 'lan', 'home.arpa'];
const RESERVED_DOMAINS = [...GITHUB_DOMAINS, ...VENDOR_HOSTS, 'anthropic.com', 'claude.ai', 'openai.com', 'chatgpt.com'];
/** Keys a run never gets by name: the connections' tokens (only the host holds those), GitHub's, and an agent's own. */
const RESERVED_KEYS = new Set<string>([
  ...Object.values(CLOUD_KEY_FOR),
  'GH_TOKEN',
  'GITHUB_TOKEN',
  ...CLOUD_HARNESS_IDS.flatMap(exclusiveCredentialNames),
]);

const under = (folder: string, path: string): boolean => path.startsWith(`${folder}/`);
const inOrAt = (domain: string, name: string): boolean => name === domain || name.endsWith(`.${domain}`);

/**
 * Why these keys may not be kept for a run that uses `uses`; null when they
 * may. Only a connection's token, and only of a connection the spec has.
 * `prompt-put` is parsed with it, and the host asks it of `prompt-keys`, which
 * carries no spec.
 */
export function runKeysProblem(uses: Pick<RunUses, 'limits'>, keys: Readonly<Record<string, string>>): string | null {
  const allowed: string[] = connectionsOf(uses).map((service) => CLOUD_KEY_FOR[service]);
  const extra = Object.keys(keys).find((name) => !allowed.includes(name));
  return extra === undefined ? null : `not a connection this automation uses: ${extra.slice(0, 80)}`;
}

/** Why a sealed run may not list this site; null when it may. */
export function runHostProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !HOST.test(name) || PRIVATE_SUFFIXES.some((s) => inOrAt(s, name))) {
    return `Not a public host name: ${String(name).slice(0, 80)}`;
  }
  if (RESERVED_DOMAINS.some((d) => inOrAt(d, name))) return `Reached another way, so not listed as a site: ${name}`;
  return null;
}

function list(raw: unknown, max: number, ok: (v: string) => boolean): string[] | null {
  if (!Array.isArray(raw) || raw.length > max || new Set(raw).size !== raw.length) return null;
  return raw.every((v) => typeof v === 'string' && ok(v)) ? [...(raw as string[])] : null;
}

const homeOrUnder = (path: unknown, home: string): path is string => path === home || namedPathProblem(path, home) === null;

function networkOf(raw: unknown): RunNetwork | null {
  const n = raw as RunNetwork | null;
  if (n?.mode === 'open') return { mode: 'open' };
  if (n?.mode !== 'sealed') return null;
  const hosts = list(n.hosts, RUN_HOSTS_MAX, (h) => runHostProblem(h) === null);
  return hosts && { mode: 'sealed', hosts };
}

/** The database queries, each of a project the limits name. */
function queriesOf(raw: unknown, limits: AutomationLimits | null | undefined): RunQuery[] | null {
  if (!Array.isArray(raw) || raw.length > RUN_QUERIES_MAX) return null;
  const projects = new Set(limits?.supabase?.projects ?? []);
  const seen = new Set<string>();
  const queries: RunQuery[] = [];
  let chars = 0;
  for (const q of raw as Array<RunQuery | null>) {
    if (!q || typeof q.project !== 'string' || !projects.has(q.project)) return null;
    if (typeof q.text !== 'string' || !q.text.trim() || q.text.length > RUN_QUERY_CHARS || UNSEEN.test(q.text)) return null;
    chars += q.text.length;
    const key = JSON.stringify([q.project, q.text]);
    if (seen.has(key)) return null;
    seen.add(key);
    queries.push({ project: q.project, text: q.text });
  }
  return chars > RUN_QUERIES_CHARS ? null : queries;
}

/** `undefined`: not limits. */
function limitsOf(raw: unknown): AutomationLimits | null | undefined {
  if (raw === null) return null;
  const l = raw as AutomationLimits | undefined;
  if (!l || typeof l !== 'object' || (!l.supabase && !l.vercel)) return undefined;
  try {
    return checkLimits(l, connectionsOf({ limits: l }).map((service) => CLOUD_KEY_FOR[service]));
  } catch {
    return undefined;
  }
}

function commandOf(raw: unknown, home: string): RunCommand | null | undefined {
  if (raw === null) return null;
  const c = raw as RunCommand | undefined;
  if (!c || typeof c.command !== 'string' || !c.command.trim() || c.command.length > COMMAND_MAX_CHARS) return undefined;
  if (!homeOrUnder(c.cwd, home)) return undefined;
  if (!Number.isInteger(c.timeoutMinutes) || c.timeoutMinutes < 1 || c.timeoutMinutes > CLOUD_TIMEOUT_MAX_MINUTES) return undefined;
  return { command: c.command, cwd: c.cwd, timeoutMinutes: c.timeoutMinutes };
}

function postTargetOf(raw: unknown): RunPostTarget | null | undefined {
  if (raw === null) return null;
  const p = raw as RunPostTarget | undefined;
  if (!p || typeof p.chatId !== 'string' || !CHAT.test(p.chatId) || !isCloudHarnessId(p.agent)) return undefined;
  if (typeof p.title !== 'string' || !p.title || p.title.length > 200) return undefined;
  if (p.model !== null && (typeof p.model !== 'string' || !p.model || p.model.length > 200)) return undefined;
  return { chatId: p.chatId, title: p.title, agent: p.agent, model: p.model };
}

/**
 * What a run uses, every field checked and nothing extra; null otherwise. A
 * path spelled as a folder, a pattern, a link-like spelling, a refused folder, a
 * file of keys or a sign-in (`secretPathProblem`), a state file that could be
 * code, data access on an `open` network and anything past a cap are all
 * refused. Nothing here reads the disk: a folder spelled like a file is taken,
 * and the Mac refuses it when it reads it (`readNamedFile`). `home`: the Mac's
 * home folder.
 */
export function parseRunUses(raw: unknown, home: string): RunUses | null {
  const u = raw as RunUses | null;
  if (!u || typeof u !== 'object') return null;
  const file = (p: string) => namedPathProblem(p, home) === null && secretPathProblem(p, home) === null;
  const source = list(u.source, RUN_FILES_MAX, file);
  const instructions = list(u.instructions, RUN_FILES_MAX, file);
  const state = list(u.state, RUN_FILES_MAX, (p) => file(p) && stateNameProblem(p) === null);
  const projectKeys = list(u.projectKeys, RUN_PROJECT_KEYS_MAX, (k) => ENV_NAME.test(k) && !RESERVED_KEYS.has(k));
  const mcp = list(u.mcp, RUN_MCP_MAX, (id) => MCP.test(id));
  const tools = list(u.tools, RUN_TOOLS_MAX, (t) => TOOL.test(t));
  const network = networkOf(u.network);
  const limits = limitsOf(u.limits);
  const command = commandOf(u.command, home);
  const postsTo = postTargetOf(u.postsTo);
  const queries = queriesOf(u.queries, limits);
  if (!source || !instructions || !state || !queries || !projectKeys || !mcp || !tools || !network) return null;
  if (limits === undefined || command === undefined || postsTo === undefined) return null;
  if (u.folder !== null && !homeOrUnder(u.folder, home)) return null;

  const files = [...source, ...instructions, ...state];
  if (files.length > RUN_FILES_MAX || new Set(files).size !== files.length) return null;
  // Named as a file and as a folder: of another file, or where the run or its command starts.
  const folders = [u.folder, command?.cwd].filter((f): f is string => typeof f === 'string');
  if (files.some((p) => files.some((other) => under(p, other)) || folders.some((f) => f === p || under(p, f)))) return null;
  if (network.mode === 'open' && readsData({ limits, projectKeys, mcp })) return null;

  const clean: RunUses = { folder: u.folder, source, instructions, state, limits, queries, projectKeys, mcp, tools, network, command, postsTo };
  return canonicalJson(clean) === canonicalJson(u) ? clean : null;
}

/**
 * Why these are not the files of `uses`; null when they are. Every file it
 * reads is there, each state file at most once (one not written yet is not),
 * nothing else is, state is data, and each kind is within its cap. The bytes
 * come from the other side, so they are never trusted to be either.
 */
export function runFilesProblem(uses: Pick<RunUses, 'source' | 'instructions' | 'state'>, files: unknown): string | null {
  if (!Array.isArray(files) || files.length > RUN_FILES_MAX) return 'not a file list';
  const read = new Set([...uses.source, ...uses.instructions]);
  const written = new Set(uses.state);
  const seen = new Set<string>();
  const bytes = { source: 0, state: 0 };
  for (const f of files as Array<AutomationFile | null>) {
    if (!f || (f.role !== 'source' && f.role !== 'state') || typeof f.path !== 'string') return 'a file is malformed';
    if (!isAbsolute(f.path) || posix.normalize(f.path) !== f.path) return 'a file is malformed';
    if (!(f.role === 'source' ? read : written).has(f.path) || seen.has(f.path)) return 'the files are not the approved ones';
    seen.add(f.path);
    // A time before 1970 is taken: a script may have set it.
    if (typeof f.bytes !== 'string' || !/^[A-Za-z0-9_-]*$/.test(f.bytes) || !Number.isSafeInteger(f.mtimeMs)) return 'a file is malformed';
    const content = Buffer.from(f.bytes, 'base64url');
    bytes[f.role] += content.length;
    if (f.role === 'state' && stateFileProblem(f.path, content)) return 'a state file holds data only';
  }
  if (bytes.source > SOURCE_BYTES_MAX) return 'the source files are too large';
  if (bytes.state > STATE_BYTES_MAX) return 'the state files are too large';
  return [...read].some((p) => !seen.has(p)) ? 'a file the run reads is not there' : null;
}
