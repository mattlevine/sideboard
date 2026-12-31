/**
 * What the person approves for an automation's cloud runs, and the signed
 * records the Mac sends about it (docs/system/cloud-automations-grant.md).
 * Both sides use this: the Mac signs with its device key, the cloud host checks
 * the signature against its owner's key.
 */
import { canonicalJson, sha256B64url, utf8 } from '../encoding.js';
import { LINE_PREFIX, signLine, verifyLine } from '../keys.js';
import { normalizeWhen } from '../../store/schedule-when.js';
import { namedPathProblem, stateNameProblem } from './named-files.js';
import type { AutomationFile, AutomationGrant, AutomationLimits } from './types.js';

export const CLOUD_FILES_MAX = 50;
/** The most Vercel projects one team's limits name. */
export const VERCEL_PROJECTS_MAX = 50;
/** All source files together. */
export const SOURCE_BYTES_MAX = 5 * 1024 * 1024;
/** The state set (the design's cap). */
export const STATE_BYTES_MAX = 5 * 1024 * 1024;
export const KEY_VALUE_MAX_CHARS = 8 * 1024;
export const CLOUD_TIMEOUT_MAX_MINUTES = 10;
export const CLOUD_MIN_INTERVAL_MS = 5 * 60_000;
export const REQUESTS_PER_RUN_MAX = 500;
export const WINDOW_MINUTES_MAX = 7 * 24 * 60;

/** The only keys the host can put into a run's requests, and the limits each one needs. */
export const CLOUD_KEY_FOR = { supabase: 'SUPABASE_ACCESS_TOKEN', vercel: 'VERCEL_TOKEN' } as const;

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const VERCEL_PROJECT = /^prj_[A-Za-z0-9]{1,64}$/;
const FIELD = /^[A-Za-z0-9_.]{1,100}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const AUTOMATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function count(value: unknown, max: number, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${what} is a whole number from 1 to ${max}`);
  }
  return value;
}

function names(value: unknown, pattern: RegExp, max: number, what: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${what}: not a list`);
  const out = [...new Set(value.map((v) => String(v).trim()).filter(Boolean))].sort();
  const bad = out.find((v) => !pattern.test(v));
  if (bad) throw new Error(`${what}: not a name: ${bad.slice(0, 80)}`);
  if (out.length > max) throw new Error(`${what}: at most ${max}`);
  return out;
}

/** A variable is sent and shown as it is, so none may carry a vendor key's name. The host refuses such a run. */
export const keyAsVariable = (variables: Record<string, string>): string | undefined =>
  (Object.values(CLOUD_KEY_FOR) as string[]).find((key) => Object.hasOwn(variables, key));

/** Checked request limits. Each vendor with limits needs its key, and each key its limits. */
export function checkLimits(raw: AutomationLimits, keyNames: readonly string[]): AutomationLimits {
  const other = keyNames.find((key) => !(Object.values(CLOUD_KEY_FOR) as string[]).includes(key));
  if (other) {
    throw new Error(
      `A cloud run can use only ${Object.values(CLOUD_KEY_FOR).join(' and ')}: the host has no rule for ${other}`,
    );
  }
  const out: AutomationLimits = {
    maxRequestsPerRun: count(raw?.maxRequestsPerRun, REQUESTS_PER_RUN_MAX, 'Requests per run'),
  };
  if (raw.supabase) {
    const projects = names(raw.supabase.projects, NAME, 10, 'Supabase projects');
    if (!projects.length) throw new Error('Name the Supabase projects');
    out.supabase = {
      projects,
      settingFields: names(raw.supabase.settingFields ?? [], FIELD, 50, 'Supabase setting fields'),
      maxWindowMinutes: count(raw.supabase.maxWindowMinutes, WINDOW_MINUTES_MAX, 'The Supabase time window'),
    };
  }
  if (raw.vercel) {
    const teamId = String(raw.vercel.teamId ?? '').trim();
    if (!NAME.test(teamId)) throw new Error('Name the Vercel team id');
    const projects = names(raw.vercel.projects ?? [], VERCEL_PROJECT, VERCEL_PROJECTS_MAX, 'Vercel project ids');
    const all = raw.vercel.allProjects === true;
    if (!projects.length && !all) throw new Error('Name the Vercel project ids (prj_…)');
    out.vercel = { teamId, projects, ...(all ? { allProjects: true as const } : {}), maxWindowMinutes: count(raw.vercel.maxWindowMinutes, WINDOW_MINUTES_MAX, 'The Vercel time window') };
  }
  for (const [vendor, key] of Object.entries(CLOUD_KEY_FOR) as Array<['supabase' | 'vercel', string]>) {
    const listed = keyNames.includes(key);
    if (out[vendor] && !listed) throw new Error(`Add the key ${key} to the automation, or remove the ${vendor} limits`);
    if (!out[vendor] && listed) throw new Error(`Set the ${vendor} limits for the key ${key}`);
  }
  return out;
}

const strings = (value: unknown, max: number): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every((v) => typeof v === 'string') ? (value as string[]) : null;

/**
 * A grant as it arrives: every field checked, nothing extra. Later slices make
 * folders from these paths, so none may point outside the home folder.
 */
export function parseGrant(raw: unknown): AutomationGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as AutomationGrant;
  const sourceFiles = strings(g.sourceFiles, CLOUD_FILES_MAX);
  const stateFiles = strings(g.stateFiles, CLOUD_FILES_MAX);
  const keyNames = strings(g.keyNames, 2);
  if (!sourceFiles?.length || !stateFiles || !keyNames) return null;
  if (typeof g.id !== 'string' || !AUTOMATION_ID.test(g.id)) return null;
  if (![g.name, g.chatId, g.command, g.cwd, g.home].every((v) => typeof v === 'string' && v.length > 0 && v.length <= 4096)) return null;
  if (typeof g.safeToRunTwice !== 'boolean' || !g.home.startsWith('/')) return null;
  if (g.cwd !== g.home && namedPathProblem(g.cwd, g.home)) return null;
  if (sourceFiles.some((p) => namedPathProblem(p, g.home))) return null;
  if (stateFiles.some((p) => namedPathProblem(p, g.home) || stateNameProblem(p) || sourceFiles.includes(p))) return null;
  const variables = g.variables;
  if (!variables || typeof variables !== 'object' || Array.isArray(variables)) return null;
  if (!Object.entries(variables).every(([k, v]) => ENV_NAME.test(k) && typeof v === 'string' && v.length <= 2000)) return null;
  if (keyAsVariable(variables)) return null;
  try {
    const limits = checkLimits(g.limits, keyNames);
    // A command automation's approval names each project; only a prompt automation's may name them all.
    if (limits.vercel?.allProjects) return null;
    const clean: AutomationGrant = {
      id: g.id,
      name: g.name,
      when: normalizeWhen(g.when),
      chatId: g.chatId,
      command: g.command,
      cwd: g.cwd,
      home: g.home,
      variables: { ...variables },
      keyNames: [...keyNames],
      timeoutMinutes: count(g.timeoutMinutes, CLOUD_TIMEOUT_MAX_MINUTES, 'The time limit'),
      sourceFiles: [...sourceFiles],
      stateFiles: [...stateFiles],
      limits,
      safeToRunTwice: g.safeToRunTwice,
    };
    // What was signed is what is stored: a field dropped or changed here refuses the whole grant.
    return canonicalJson(clean) === canonicalJson(g) ? clean : null;
  } catch {
    return null;
  }
}

export const grantHash = (grant: AutomationGrant): string => sha256B64url(utf8(canonicalJson(grant)));

/** Hash of the grant and the source files' contents. */
export function versionOf(grant: AutomationGrant, sources: ReadonlyArray<{ path: string; sha256: string }>): string {
  const files = [...sources].sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => [f.path, f.sha256]);
  return sha256B64url(utf8(canonicalJson({ grant, files })));
}

export const hashOfFile = (file: Pick<AutomationFile, 'bytes'>): string => sha256B64url(utf8(file.bytes));

export type FileHash = { path: string; sha256: string };

export const fileHashes = (files: readonly AutomationFile[]): FileHash[] =>
  files.map((f) => ({ path: f.path, sha256: hashOfFile(f) }));

export const sourceHashes = (files: readonly AutomationFile[]): FileHash[] => fileHashes(files.filter((f) => f.role === 'source'));

/** One name for the contents of the source files, whatever the grant says. */
export const sourcesDigest = (files: readonly AutomationFile[]): string =>
  sha256B64url(utf8(canonicalJson(sourceHashes(files).sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => [f.path, f.sha256]))));

/** The person's approval of one grant for one cloud host. */
export interface SignedGrant {
  grant: AutomationGrant;
  /** The cloud host's identity key. */
  host: string;
  /** The Mac's device key. */
  signer: string;
  at: number;
  sig: string;
}

const grantBytes = (s: Pick<SignedGrant, 'grant' | 'host' | 'at'>) =>
  utf8(canonicalJson({ v: 1, kind: 'grant', host: s.host, at: s.at, grant: s.grant }));

export function signGrant(
  device: { secretKey: string; publicKey: string },
  input: { grant: AutomationGrant; host: string; at: number },
): SignedGrant {
  return { ...input, signer: device.publicKey, sig: signLine(device.secretKey, LINE_PREFIX.automation, grantBytes(input)) };
}

/** The grant, when this key signed exactly it for this host. */
export function verifyGrant(raw: unknown, expect: { signer: string; host: string }): AutomationGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as SignedGrant;
  if (s.signer !== expect.signer || s.host !== expect.host || !Number.isSafeInteger(s.at)) return null;
  const grant = parseGrant(s.grant);
  if (!grant || typeof s.sig !== 'string') return null;
  return verifyLine(expect.signer, LINE_PREFIX.automation, grantBytes({ grant, host: s.host, at: s.at }), s.sig) ? grant : null;
}

/** One set of the source files under a grant. */
export interface SignedSet {
  id: string;
  version: string;
  host: string;
  signer: string;
  at: number;
  sig: string;
}

const setBytes = (s: Pick<SignedSet, 'id' | 'version' | 'host' | 'at'>) =>
  utf8(canonicalJson({ v: 1, kind: 'set', host: s.host, at: s.at, id: s.id, version: s.version }));

export function signSet(
  device: { secretKey: string; publicKey: string },
  input: { id: string; version: string; host: string; at: number },
): SignedSet {
  return { ...input, signer: device.publicKey, sig: signLine(device.secretKey, LINE_PREFIX.automation, setBytes(input)) };
}

export function verifySet(raw: unknown, expect: { signer: string; host: string }): SignedSet | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as SignedSet;
  if (s.signer !== expect.signer || s.host !== expect.host || !Number.isSafeInteger(s.at)) return null;
  if (typeof s.id !== 'string' || typeof s.version !== 'string' || typeof s.sig !== 'string') return null;
  return verifyLine(expect.signer, LINE_PREFIX.automation, setBytes(s), s.sig) ? s : null;
}
