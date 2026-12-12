import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Thread, ThreadMessage } from '../types/thread.js';
import { GLOBAL_WORKSPACE_ID } from './global-workspace.js';
import { threadsDir } from './paths.js';
import { listThreads } from './thread-store.js';

/**
 * Read-only digest of recurring friction in the local chat archive (Settings →
 * History) and Dev-script logs. The self-improvement loop reads it to find an
 * ongoing issue worth fixing. Nothing here writes, and the output stays on this
 * Mac: the loop's own log (`~/.sideboard/self-improvement.md`) is the durable
 * record once History retention strips old transcripts.
 */

/** Who can fix it. `sideboard` = a Sideboard tool, adapter, or host path. */
export type HistorySignalOwner = 'sideboard' | 'agent' | 'person' | 'repo';

export type HistorySignalKind =
  | 'tool-error'
  | 'crash-recover'
  | 'failed-chat'
  | 'quota'
  | 'checks-failed'
  | 'run-script'
  | 'correction';

export interface HistorySignalSample {
  chatId: string;
  title: string;
  repo: string;
  at: string;
  excerpt: string;
}

export interface HistorySignal {
  key: string;
  kind: HistorySignalKind;
  owner: HistorySignalOwner;
  label: string;
  count: number;
  chats: number;
  firstSeen: string;
  lastSeen: string;
  samples: HistorySignalSample[];
}

export interface HistorySignalsDigest {
  since: string;
  until: string;
  scanned: { chats: number; messages: number; runLogs: number };
  /**
   * Tool results a person's Stop or mid-turn message caused. Not friction a
   * Sideboard fix removes, so they are counted here instead of as signals.
   */
  interrupts: number;
  signals: HistorySignal[];
}

export interface HistoryRunLogInput {
  /** File name without `.run.log.json` (`wt-<hash>-run-<script>`). */
  key: string;
  mtimeMs: number;
  scriptName?: string;
  exitCode?: number | null;
  output?: string;
}

export interface DigestHistorySignalsInput {
  threads: Thread[];
  runLogs?: HistoryRunLogInput[];
  sinceMs: number;
  untilMs?: number;
  /** Signals to return, highest score first. */
  limit?: number;
}

const SAMPLE_MAX = 3;
const EXCERPT_MAX = 160;
const LABEL_MAX = 140;
export const HISTORY_SIGNALS_LIMIT_DEFAULT = 15;

/** A Sideboard surface or a person repeating themselves outranks an agent typo. */
const OWNER_WEIGHT: Record<HistorySignalOwner, number> = {
  sideboard: 3,
  person: 3,
  repo: 1,
  agent: 1,
};

const RECOVER_PREFIX = 'The previous agent process ended before it finished.';

/** A person pushing back on the last agent turn. Heuristic; the loop judges. */
const CORRECTION_RE =
  /^(no[,.! ]|nope\b|wrong\b|that'?s (not|wrong)|still (broken|not|doesn|fails|failing)|it (still )?(doesn'?t|didn'?t|isn'?t|wasn'?t)|why (did|didn'?t|is|are|does)\b|you (didn'?t|forgot|broke|missed)|stop\b|don'?t\b|dont\b|again[,.!]|this is (wrong|broken)|not what i)/i;

/**
 * Tool results that only a stop leaves: Claude Code's interrupt marker,
 * OpenCode's aborted tool, and a bare `aborted` tool output.
 */
const INTERRUPT_TEXT_RE =
  /^\[Request interrupted by user|^Tool execution aborted\b|^aborted(?: by user)?\.?$|^The operation was aborted\b/i;

/**
 * Transport errors a killed agent process leaves on its in-flight tool (MCP
 * `Connection closed`, an aborted permission prompt). A real host failure leaves
 * the same text, so these count as an interrupt only when the turn ended there
 * and a person spoke next.
 */
const CUT_OFF_TEXT_RE = /\bConnection closed\b|\bAbortError\b|\bstream closed before\b/i;

/** Signal exits from Stop (SIGINT / SIGTERM) are not failures. */
const STOP_EXIT_CODES = new Set([0, 130, 143]);

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clip(value: string, max: number): string {
  const line = oneLine(value);
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Pull the message out of a JSON tool result (`{error:{message}}`, `{error:"…"}`). */
export function extractErrorText(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (!text.startsWith('{')) return text;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const error = parsed.error;
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === 'string' && message.trim()) return message.trim();
    }
    for (const value of [parsed.lastError, error, parsed.message]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  } catch {
    // not JSON; fall through
  }
  return text;
}

function meaningfulLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The line that names the problem. `Exit code 1` alone groups every shell failure. */
function headline(text: string): string {
  const lines = meaningfulLines(text);
  const first = lines[0] ?? '';
  if (/^exit code \d+$/i.test(first) && lines[1]) return `${first} ${lines[1]}`;
  return first;
}

/**
 * Collapse ids, URLs, paths, and numbers so the same issue in different chats
 * shares one key.
 */
export function normalizeSignalText(text: string): string {
  return clip(
    text
      .replace(/https?:\/\/[^\s)]+/g, '<url>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
      .replace(/(?:~|\B\/)[\w.@+-]*(?:\/[\w.@+()-]*)+/g, '<path>')
      .replace(/\([^)]*\)/g, '')
      .replace(/\d+/g, '<n>')
      .replace(/\s+([:,.;])(?=\s|$)/g, '$1'),
    LABEL_MAX,
  );
}

function msOf(iso: string | undefined | null): number {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : NaN;
}

function inWindow(ms: number, sinceMs: number, untilMs: number): boolean {
  return Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;
}

function repoOf(thread: Thread): string {
  const path = thread.repoPath?.trim();
  if (!path) return '';
  const name = basename(path);
  return name === GLOBAL_WORKSPACE_ID ? 'Global' : name;
}

function toolOwner(name: string): HistorySignalOwner {
  return /^mcp__sideboard/.test(name) || name.startsWith('sideboard_') ? 'sideboard' : 'agent';
}

type ToolPart = Extract<NonNullable<ThreadMessage['parts']>[number], { type: 'tool' }>;

/** Nothing after `index` produced output: no text, and later tools have no result. */
function turnEndedAt(parts: NonNullable<ThreadMessage['parts']>, index: number): boolean {
  return parts.slice(index + 1).every((p) => {
    if (p.type === 'tool') return !p.result?.trim();
    return p.type === 'thinking' || !p.text.trim();
  });
}

/**
 * True when a person's Stop or mid-turn message caused this tool error. Stop
 * kills the agent process, so its in-flight tool fails as the person's next
 * message arrives.
 */
export function isInterruptedToolResult(
  part: ToolPart,
  parts: NonNullable<ThreadMessage['parts']>,
  next: ThreadMessage | undefined,
): boolean {
  const text = extractErrorText(part.result);
  if (INTERRUPT_TEXT_RE.test(text)) return true;
  if (!CUT_OFF_TEXT_RE.test(text)) return false;
  const personSpokeNext = next?.role === 'user' && next.origin !== 'continue';
  return personSpokeNext && turnEndedAt(parts, parts.indexOf(part));
}

type Bucket = Omit<HistorySignal, 'chats'> & { chatIds: Set<string> };

class SignalCollector {
  private readonly buckets = new Map<string, Bucket>();
  interrupts = 0;

  add(
    key: string,
    kind: HistorySignalKind,
    owner: HistorySignalOwner,
    label: string,
    at: string,
    sample: Omit<HistorySignalSample, 'at'>,
  ): void {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        kind,
        owner,
        label,
        count: 0,
        firstSeen: at,
        lastSeen: at,
        samples: [],
        chatIds: new Set(),
      };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (at < bucket.firstSeen) bucket.firstSeen = at;
    if (at > bucket.lastSeen) bucket.lastSeen = at;
    const newChat = !bucket.chatIds.has(sample.chatId);
    bucket.chatIds.add(sample.chatId);
    // One sample per chat, so three samples show three places it happened.
    if (newChat && bucket.samples.length < SAMPLE_MAX) {
      bucket.samples.push({ ...sample, at, excerpt: clip(sample.excerpt, EXCERPT_MAX) });
    }
  }

  ranked(limit: number): HistorySignal[] {
    const rows = [...this.buckets.values()].map(({ chatIds, ...rest }) => ({
      ...rest,
      chats: chatIds.size,
    }));
    const score = (s: HistorySignal) => s.chats * OWNER_WEIGHT[s.owner];
    rows.sort(
      (a, b) =>
        score(b) - score(a) ||
        b.count - a.count ||
        b.lastSeen.localeCompare(a.lastSeen) ||
        a.key.localeCompare(b.key),
    );
    return rows.slice(0, Math.max(0, limit));
  }
}

function collectMessage(
  collector: SignalCollector,
  thread: Thread,
  message: ThreadMessage,
  previous: ThreadMessage | undefined,
  next: ThreadMessage | undefined,
): void {
  const base = { chatId: thread.id, title: thread.title ?? '', repo: repoOf(thread) };
  const at = message.ts;

  if (message.role === 'user' && message.origin === 'continue') {
    const text = message.text ?? '';
    if (!text.startsWith(RECOVER_PREFIX)) return;
    const reason = text.slice(RECOVER_PREFIX.length).replace(/^\s*Error:\s*/i, '');
    const norm = normalizeSignalText(headline(reason)) || 'no reason recorded';
    collector.add(
      `crash-recover:${thread.agent}:${norm}`,
      'crash-recover',
      'sideboard',
      `${thread.agent} turn ended early: ${norm}`,
      at,
      { ...base, excerpt: headline(reason) },
    );
    return;
  }

  if (message.role === 'user') {
    if (previous?.role !== 'agent') return;
    const text = (message.text ?? '').trim();
    if (!CORRECTION_RE.test(text)) return;
    collector.add('correction', 'correction', 'person', 'Person pushed back on the last agent turn', at, {
      ...base,
      excerpt: text,
    });
    return;
  }

  if (message.role !== 'agent') return;
  const parts = message.parts ?? [];
  for (const part of parts) {
    if (part.type !== 'tool' || part.status !== 'error') continue;
    if (isInterruptedToolResult(part, parts, next)) {
      collector.interrupts += 1;
      continue;
    }
    const raw = extractErrorText(part.result);
    const line = headline(raw);
    const norm = normalizeSignalText(line) || 'error with no message';
    collector.add(
      `tool-error:${part.name}:${norm}`,
      'tool-error',
      toolOwner(part.name),
      `${part.name}: ${norm}`,
      at,
      { ...base, excerpt: line || raw },
    );
  }
}

function collectThreadState(
  collector: SignalCollector,
  thread: Thread,
  sinceMs: number,
  untilMs: number,
): void {
  const at = thread.updatedAt;
  if (!inWindow(msOf(at), sinceMs, untilMs)) return;
  const base = { chatId: thread.id, title: thread.title ?? '', repo: repoOf(thread) };

  const lastError = thread.lastError?.trim();
  if (lastError || thread.status === 'error' || thread.status === 'broken') {
    const line = headline(lastError ?? '') || thread.status;
    const norm = normalizeSignalText(line);
    collector.add(
      `failed-chat:${thread.agent}:${norm}`,
      'failed-chat',
      'sideboard',
      `${thread.agent} chat failed: ${norm}`,
      at,
      { ...base, excerpt: line },
    );
  }
  if (thread.quotaResumeAt || thread.quotaContinuedFromId) {
    collector.add(
      `quota:${thread.agent}`,
      'quota',
      'agent',
      `${thread.agent} hit a usage limit`,
      at,
      { ...base, excerpt: thread.quotaResumeAt ? `resumes ${thread.quotaResumeAt}` : 'continued in a new chat' },
    );
  }
  if (thread.prChecksFailed) {
    const repo = repoOf(thread) || 'repo';
    collector.add(
      `checks-failed:${repo}`,
      'checks-failed',
      'repo',
      `Pull request checks failed in ${repo}`,
      at,
      { ...base, excerpt: thread.prUrl ?? '' },
    );
  }
}

function collectRunLog(collector: SignalCollector, log: HistoryRunLogInput): void {
  if (log.exitCode == null || STOP_EXIT_CODES.has(log.exitCode)) return;
  const script = log.scriptName?.trim() || log.key.replace(/^.*-run-/, '') || 'script';
  const errorLines = meaningfulLines(log.output ?? '').filter((l) => /error|ERR!|failed/i.test(l));
  const line = errorLines[errorLines.length - 1] ?? `exit code ${log.exitCode}`;
  const norm = normalizeSignalText(line);
  collector.add(
    `run-script:${script}:${norm}`,
    'run-script',
    'repo',
    `Run script "${script}" exited ${log.exitCode}: ${norm}`,
    new Date(log.mtimeMs).toISOString(),
    { chatId: log.key, title: `${script} run log`, repo: '', excerpt: line },
  );
}

/** Pure: group friction in `threads` and `runLogs` between `sinceMs` and `untilMs`. */
export function digestHistorySignals(input: DigestHistorySignalsInput): HistorySignalsDigest {
  const untilMs = input.untilMs ?? Date.now();
  const { sinceMs } = input;
  const collector = new SignalCollector();
  let chats = 0;
  let messages = 0;
  let runLogs = 0;

  for (const thread of input.threads) {
    let touched = false;
    const list = thread.messages ?? [];
    for (let i = 0; i < list.length; i += 1) {
      const message = list[i]!;
      if (!inWindow(msOf(message.ts), sinceMs, untilMs)) continue;
      touched = true;
      messages += 1;
      collectMessage(collector, thread, message, list[i - 1], list[i + 1]);
    }
    if (inWindow(msOf(thread.updatedAt), sinceMs, untilMs)) touched = true;
    if (touched) chats += 1;
    collectThreadState(collector, thread, sinceMs, untilMs);
  }

  for (const log of input.runLogs ?? []) {
    if (!inWindow(log.mtimeMs, sinceMs, untilMs)) continue;
    runLogs += 1;
    collectRunLog(collector, log);
  }

  return {
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    scanned: { chats, messages, runLogs },
    interrupts: collector.interrupts,
    signals: collector.ranked(input.limit ?? HISTORY_SIGNALS_LIMIT_DEFAULT),
  };
}

/** `7d`, `36h`, or an ISO date. Returns epoch ms. */
export function parseHistorySince(value: string, nowMs = Date.now()): number {
  const text = value.trim();
  const rel = /^(\d+)\s*([dh])$/i.exec(text);
  if (rel) {
    const unit = rel[2]!.toLowerCase() === 'd' ? 86_400_000 : 3_600_000;
    return nowMs - Number(rel[1]) * unit;
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error(`--since must be like 7d, 36h, or an ISO date (got ${value})`);
  return ms;
}

function readRunLogs(dir: string): HistoryRunLogInput[] {
  const rows: HistoryRunLogInput[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.run.log.json')) continue;
    const path = join(dir, name);
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<HistoryRunLogInput>;
      rows.push({
        key: name.replace(/\.run\.log\.json$/, ''),
        mtimeMs: statSync(path).mtimeMs,
        scriptName: raw.scriptName,
        exitCode: typeof raw.exitCode === 'number' ? raw.exitCode : null,
        output: typeof raw.output === 'string' ? raw.output : '',
      });
    } catch {
      // skip unreadable logs
    }
  }
  return rows;
}

/** Read this Mac's chat archive and run logs. Read-only. */
export function readHistorySignals(
  opts: { sinceMs: number; untilMs?: number; limit?: number },
): HistorySignalsDigest {
  return digestHistorySignals({
    threads: listThreads({ includeArchived: true }),
    runLogs: readRunLogs(threadsDir()),
    ...opts,
  });
}

/** Plain-text report for the CLI and the self-improvement chat. */
export function formatHistorySignals(digest: HistorySignalsDigest): string {
  const day = (iso: string) => iso.slice(0, 10);
  const { chats, messages, runLogs } = digest.scanned;
  const lines = [
    `Local history ${day(digest.since)} → ${day(digest.until)}: ${chats} chats, ${messages} messages, ${runLogs} run logs`,
  ];
  if (digest.interrupts > 0) {
    const calls = digest.interrupts === 1 ? '1 tool call' : `${digest.interrupts} tool calls`;
    lines.push(`Skipped ${calls} a person interrupted (Stop or a mid-turn message); not counted as errors.`);
  }
  if (digest.signals.length === 0) {
    lines.push('No recurring friction in this window.');
    return lines.join('\n');
  }
  digest.signals.forEach((signal, i) => {
    const chatsLabel = signal.chats === 1 ? '1 chat' : `${signal.chats} chats`;
    lines.push(
      `${i + 1}. [${signal.owner}] ${signal.label} — ${signal.count}× in ${chatsLabel} (last ${day(signal.lastSeen)})`,
    );
    for (const sample of signal.samples) {
      const where = [sample.repo, sample.chatId.slice(0, 8)].filter(Boolean).join(' ');
      lines.push(`   - ${sample.title || 'untitled'} (${where}): ${sample.excerpt}`);
    }
  });
  return lines.join('\n');
}
