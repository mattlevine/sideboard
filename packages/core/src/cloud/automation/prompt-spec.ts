/**
 * Checking, signing and reading a prompt automation's approval
 * (docs/system/cloud-automations-prompts.md). Both sides use this, as
 * grant.ts does for a command's: the Mac signs with its device key, the cloud
 * host checks the signature against its owner's key.
 */
import { canonicalJson, sha256B64url, utf8 } from '../encoding.js';
import { LINE_PREFIX, signLine, verifyLine } from '../keys.js';
import { isCloudHarnessId } from '../harnesses.js';
import { normalizeWhen, type ScheduleWhen } from '../../store/schedule-when.js';
import { normalizeThinkingEffort } from '../../types/thinking-effort.js';
import { Cron } from 'croner';
import { parseDurationMs } from '../../store/schedule-when.js';
import { AUTOMATION_ID, CLOUD_KEY_FOR, KEY_VALUE_MAX_CHARS, sourceHashes, type SignedSet } from './grant.js';
import { namedPathProblem } from './named-files.js';
import { parseRunUses, runKeysProblem } from './run-uses-spec.js';
import { RUN_FILES_MAX } from './run-uses.js';
import {
  PROMPT_ATTACHMENTS_MAX,
  PROMPT_CONTENT_BYTES_MAX,
  PROMPT_MAX_CHARS,
  PROMPT_NAME_MAX_CHARS,
  PROMPT_RUN_LIMIT_MS,
  PROMPT_SHORT_RUN_LIMIT_MS,
  PROMPT_SPEC_VERSION,
  type PromptAttachment,
  type PromptAutomationCommand,
  type PromptAutomationSpec,
  type PromptProject,
  type SignedPromptSpec,
} from './prompt-types.js';
import type { AutomationFile, ClaimedAutomation } from './types.js';

const ID = /^[^\s\u0000-\u001f]{1,200}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const KINDS = new Set<PromptAttachment['kind']>(['transcript', 'file', 'issue', 'workspace', 'diff-comment', 'code-ref']);

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const orNull = <T>(v: unknown, ok: (x: unknown) => x is T): v is T | null => v === null || ok(v);
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function projectOf(raw: unknown, home: string): PromptProject | null {
  const p = raw as PromptProject | null;
  if (!p || !text(p.projectId, 200) || !text(p.repo, 200) || !REPO.test(p.repo)) return null;
  if (p.path !== null && namedPathProblem(p.path, home)) return null;
  return { projectId: p.projectId, repo: p.repo, path: p.path };
}

function attachmentsOf(raw: unknown): PromptAttachment[] | null {
  if (!Array.isArray(raw) || raw.length > PROMPT_ATTACHMENTS_MAX) return null;
  const out: PromptAttachment[] = [];
  for (const a of raw as Array<PromptAttachment | null>) {
    if (!a || !text(a.id, 200) || !text(a.name, 500) || !KINDS.has(a.kind) || typeof a.content !== 'string') return null;
    if (a.path !== undefined && !text(a.path, 1024)) return null;
    out.push({ id: a.id, name: a.name, kind: a.kind, content: a.content, ...(a.path !== undefined ? { path: a.path } : {}) });
  }
  return out;
}

/** What the prompt and attachments take in the frame that carries a run, escaping and all. */
export const promptContentBytes = (prompt: string, attachments: readonly PromptAttachment[]): number =>
  utf8(JSON.stringify([prompt, attachments])).length;

/** A spec as it arrives: every field checked, nothing extra. Null when it is not one. */
export function parsePromptSpec(raw: unknown): PromptAutomationSpec | null {
  const s = raw as PromptAutomationSpec | null;
  if (!s || typeof s !== 'object' || s.v !== PROMPT_SPEC_VERSION) return null;
  if (typeof s.id !== 'string' || !AUTOMATION_ID.test(s.id) || !text(s.name, PROMPT_NAME_MAX_CHARS)) return null;
  if (typeof s.home !== 'string' || !s.home.startsWith('/')) return null;
  const ticket = (s.when as ScheduleWhen | undefined)?.kind === 'ticket-assigned';
  // A ticket-assigned one may have no prompt of its own.
  if (typeof s.prompt !== 'string' || s.prompt.length > PROMPT_MAX_CHARS || (!s.prompt && !ticket)) return null;
  const attachments = attachmentsOf(s.attachments);
  const project = s.project === null ? null : projectOf(s.project, s.home);
  if (!attachments || (s.project !== null && !project)) return null;
  const uses = parseRunUses(s.uses, s.home);
  // A project's keys come only with the project.
  if (!uses || (!project && uses.projectKeys.length > 0)) return null;
  if (promptContentBytes(s.prompt, attachments) > PROMPT_CONTENT_BYTES_MAX) return null;
  if (!orNull(s.chatId, (v): v is string => typeof v === 'string' && ID.test(v))) return null;
  if (!isCloudHarnessId(s.agent)) return null;
  if (!orNull(s.model, (v): v is string => text(v, 200))) return null;
  if (s.effort !== null && normalizeThinkingEffort(s.effort) !== s.effort) return null;
  if (!orNull(s.fast, isBool) || !orNull(s.planMode, isBool) || !isBool(s.archiveChat)) return null;
  if (s.autonomy !== null && s.autonomy !== 'default' && s.autonomy !== 'full') return null;
  try {
    const clean: PromptAutomationSpec = {
      v: PROMPT_SPEC_VERSION,
      id: s.id,
      name: s.name,
      when: normalizeWhen(s.when),
      prompt: s.prompt,
      attachments,
      chatId: s.chatId,
      project,
      uses,
      agent: s.agent,
      model: s.model,
      effort: s.effort,
      fast: s.fast,
      planMode: s.planMode,
      autonomy: s.autonomy,
      archiveChat: s.archiveChat,
      home: s.home,
    };
    // What was signed is what is stored: a field dropped or changed here refuses the whole spec.
    return canonicalJson(clean) === canonicalJson(s) ? clean : null;
  } catch {
    return null;
  }
}

export const promptSpecHash = (spec: PromptAutomationSpec): string => sha256B64url(utf8(canonicalJson(spec)));

/** Hash of the spec and the contents of the files it reads: what a signed set names (grant.ts `signSet`). */
export function promptVersionOf(spec: PromptAutomationSpec, files: readonly AutomationFile[]): string {
  const sources = sourceHashes(files).sort((a, b) => (a.path < b.path ? -1 : 1)).map((f) => [f.path, f.sha256]);
  return sha256B64url(utf8(canonicalJson({ kind: 'prompt', spec, files: sources })));
}

// `kind` keeps a prompt's signature and a command grant's from ever standing for each other.
const specBytes = (s: Pick<SignedPromptSpec, 'spec' | 'host' | 'at'>) =>
  utf8(canonicalJson({ v: 1, kind: 'prompt', host: s.host, at: s.at, spec: s.spec }));

export function signPromptSpec(
  device: { secretKey: string; publicKey: string },
  input: { spec: PromptAutomationSpec; host: string; at: number },
): SignedPromptSpec {
  return { ...input, signer: device.publicKey, sig: signLine(device.secretKey, LINE_PREFIX.automation, specBytes(input)) };
}

/** The spec, when this key signed exactly it for this host. */
export function verifyPromptSpec(raw: unknown, expect: { signer: string; host: string }): PromptAutomationSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as SignedPromptSpec;
  if (s.signer !== expect.signer || s.host !== expect.host || !Number.isSafeInteger(s.at)) return null;
  const spec = parsePromptSpec(s.spec);
  if (!spec || typeof s.sig !== 'string') return null;
  return verifyLine(expect.signer, LINE_PREFIX.automation, specBytes({ spec, host: s.host, at: s.at }), s.sig) ? spec : null;
}

/** Occurrences looked at to find how close together a cron schedule fires, and from when: both sides must agree. */
const CRON_LOOK = 200;
const CRON_FROM = new Date(Date.UTC(2027, 0, 1));

/** The claims are read on every tick, so each expression is worked out once. */
const oftenCron = new Map<string, boolean>();

function cronFiresOften(expr: string, tz: string | undefined): boolean {
  const key = `${tz ?? ''} ${expr}`;
  let often = oftenCron.get(key);
  if (often === undefined) {
    const next = new Cron(expr, { ...(tz ? { timezone: tz } : {}), paused: true }).nextRuns(CRON_LOOK, CRON_FROM);
    often = next.some((at, i) => i > 0 && at.getTime() - next[i - 1]!.getTime() < PROMPT_RUN_LIMIT_MS);
    oftenCron.set(key, often);
  }
  return often;
}

/** Whether it can fire again before a run of the long limit ends. */
function firesWithinTheLimit(when: ScheduleWhen): boolean {
  if (when.kind === 'every') return (parseDurationMs(when.every) ?? 0) < PROMPT_RUN_LIMIT_MS;
  return when.kind === 'cron' && cronFiresOften(when.expr, when.tz);
}

/** How long one run of this schedule keeps its claim: less for one that fires often, so a hung run does not hold it for long. */
export const promptRunLimitMs = (when: ScheduleWhen): number =>
  firesWithinTheLimit(when) ? PROMPT_SHORT_RUN_LIMIT_MS : PROMPT_RUN_LIMIT_MS;

/** What the claim layer is given for a prompt automation, on the host and on the Mac. */
export const claimedPrompt = (spec: Pick<PromptAutomationSpec, 'id' | 'when'>): ClaimedAutomation => ({
  id: spec.id,
  when: spec.when,
  safeToRunTwice: false,
  runLimitMs: promptRunLimitMs(spec.when),
  needsMacClaim: true,
});

/** Told apart from a command automation's and a responder's in the same upload. */
export const isPromptCommand = (command: unknown): boolean =>
  String((command as { cmd?: unknown } | null)?.cmd ?? '').startsWith('prompt-');

const isFiles = (v: unknown): v is AutomationFile[] =>
  Array.isArray(v) &&
  v.length <= RUN_FILES_MAX &&
  (v as Array<Partial<AutomationFile> | null>).every(
    (f) => !!f && typeof f.path === 'string' && (f.role === 'source' || f.role === 'state') && typeof f.bytes === 'string' && Number.isSafeInteger(f.mtimeMs),
  );

/** Only a connection's token, under its env name. */
const isKeys = (v: unknown): v is Record<string, string> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.entries(v).every(([name, value]) => (Object.values(CLOUD_KEY_FOR) as string[]).includes(name) && text(value, KEY_VALUE_MAX_CHARS));

const isSet = (v: unknown): v is SignedSet => {
  const s = v as SignedSet | null;
  return !!s && [s.id, s.version, s.host, s.signer, s.sig].every((x) => typeof x === 'string') && Number.isSafeInteger(s.at);
};

/**
 * The command's shape. An approval's signature is checked with
 * {@link verifyPromptSpec}, a set's with `verifySet`, the files against the
 * approval with `runFilesProblem`, and `prompt-keys` against it with
 * `runKeysProblem` (`prompt-put` is checked here).
 */
export function parsePromptCommand(raw: unknown): PromptAutomationCommand | null {
  const c = raw as Record<string, unknown> | null;
  if (!c) return null;
  if (c.cmd === 'prompt-put') {
    const approval = c.approval as SignedPromptSpec | null;
    if (!approval || !parsePromptSpec(approval.spec) || !isBool(c.paused)) return null;
    if (!isSet(c.set) || !isFiles(c.files) || !isKeys(c.keys) || runKeysProblem(approval.spec.uses, c.keys)) return null;
    return { cmd: 'prompt-put', approval, set: c.set, files: c.files, keys: c.keys, paused: c.paused };
  }
  const id = c.id;
  if (typeof id !== 'string' || !AUTOMATION_ID.test(id)) return null;
  switch (c.cmd) {
    case 'prompt-version':
      return isSet(c.set) && isFiles(c.files) ? { cmd: c.cmd, id, set: c.set, files: c.files } : null;
    case 'prompt-keys':
      return isKeys(c.keys) ? { cmd: c.cmd, id, keys: c.keys } : null;
    case 'prompt-seen':
      return text(c.version, 200) ? { cmd: c.cmd, id, version: c.version } : null;
    case 'prompt-state':
      return isFiles(c.files) && typeof c.ago === 'number' && c.ago >= 0 ? { cmd: c.cmd, id, files: c.files, ago: c.ago } : null;
    case 'prompt-took':
      return Number.isSafeInteger(c.seq) ? { cmd: c.cmd, id, seq: c.seq as number } : null;
    case 'prompt-trial':
      return text(c.specHash, 100) && Number.isSafeInteger(c.approvedAt) ? { cmd: c.cmd, id, specHash: c.specHash, approvedAt: c.approvedAt as number } : null;
    case 'prompt-pause':
      return isBool(c.paused) ? { cmd: c.cmd, id, paused: c.paused } : null;
    case 'prompt-remove':
      return Number.isSafeInteger(c.at) ? { cmd: c.cmd, id, at: c.at as number } : null;
    default:
      return null;
  }
}
