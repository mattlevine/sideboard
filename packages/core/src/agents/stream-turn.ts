import { createInterface } from 'node:readline';
import type { AgentEvent, MessagePart, Thread, TokenUsage } from '../types/thread.js';
import { expandToolInputFileRefs } from '../util/file-ref-node.js';
import { adjustBrightsyTurnExit, parseBrightsyCliLine } from './brightsy.js';
import { createAgentStreamCoalescer } from './cursor-stream-coalesce.js';
import { maskEnvToolUseEvent } from './env-mask.js';
import {
  applyAgentEvent,
  finalizeParts,
  isBrightsyNdjsonLine,
  normalizeParseResult,
  partsToAssistantText,
  stripBrightsyNdjsonNoise,
} from './message-parts.js';
import { foldDuplicateStdout, textBlocks, textSoFar } from './stdout-replay.js';
import { applyTurnUsage, subtractUsage, withTurnScopedCost } from './usage.js';

export type AgentTurnOutcome = {
  exitCode: number | null;
  sessionId: string | null;
  assistantText: string;
  parts: MessagePart[];
  usage: TokenUsage | null;
};

export interface SpawnTurnHandle {
  pid: number | undefined;
  kill: () => void;
  done: Promise<AgentTurnOutcome>;
}

/**
 * Read one harness process's output into events, message parts and usage.
 * Every turn goes through here, local or cloud, so the same output is stored
 * the same way. Call the returned function with the exit code once the process
 * has ended and its streams are drained.
 *
 * `expandFileRefs: false` when the process runs as another user than this one:
 * a `$file:` tool argument names a file of its choosing, and expanding it
 * would read that file with this process's rights.
 */
export function collectAgentTurn(
  thread: Thread,
  streams: { stdout: NodeJS.ReadableStream | null; stderr: NodeJS.ReadableStream | null },
  parseLine: (line: string) => AgentEvent | AgentEvent[] | null,
  onEvent: (event: AgentEvent) => void,
  opts: { expandFileRefs?: boolean } = {},
): (exitCode: number | null) => AgentTurnOutcome {
  const expandFileRefs = opts.expandFileRefs !== false;
  let sessionId: string | null = thread.sessionId;
  let assistantText = '';
  let parts: MessagePart[] = [];
  let usage: TokenUsage | null = null;
  const usageByMessageId = new Map<string, TokenUsage>();
  // Claude content_block_delta / Cursor SDK / similar token streams would
  // otherwise IPC + React-render on every word.
  const outbound = createAgentStreamCoalescer(onEvent);

  const consume = (stream: NodeJS.ReadableStream | null, kind: 'stdout' | 'stderr') => {
    if (!stream) return;
    const rl = createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      try {
        if (kind === 'stderr') {
          outbound.push({ type: 'stderr', data: line });
          return;
        }
        let events = normalizeParseResult(parseLine(line));
        // Brightsy CLI `--json` lines must become tool/thinking events, never answer text.
        if (thread.agent === 'brightsy' && kind === 'stdout' && isBrightsyNdjsonLine(line)) {
          const dumped = events.some(
            (e) => e.type === 'stdout' && isBrightsyNdjsonLine(e.data),
          );
          if (events.length === 0 || dumped) {
            events = normalizeParseResult(parseBrightsyCliLine(line));
          }
        }
        for (const event of events) {
          let parsed = event;
          if (parsed.type === 'session_id') {
            sessionId = parsed.data;
            outbound.push(parsed);
            continue;
          }
          if (parsed.type === 'usage') {
            // A session total only holds earlier turns' cost when this turn
            // resumed one. Without a `sessionId` (first turn, or the retry
            // after a lost session) the CLI starts at zero.
            const data =
              parsed.scope === 'turn'
                ? withTurnScopedCost(parsed.data, thread.sessionId ? thread.messages : [])
                : parsed.data;
            let base = usage;
            const messageId = parsed.messageId;
            if (messageId && parsed.scope !== 'turn') {
              const prev = usageByMessageId.get(messageId);
              if (prev) base = subtractUsage(base, prev);
              usageByMessageId.set(messageId, data);
            }
            usage = applyTurnUsage(base, data, parsed.scope ?? 'request');
            outbound.push({ ...parsed, data });
            continue;
          }
          if (parsed.type === 'stdout') {
            if (thread.agent === 'brightsy' && isBrightsyNdjsonLine(parsed.data)) {
              continue;
            }
            // Claude streams tokens, then replays the same paragraphs as an
            // assistant snapshot and again as the result string. Keep a longer
            // snapshot's new tail; drop a chunk that is already on screen.
            const folded = foldDuplicateStdout(
              textSoFar(parts, parsed.parentId),
              parsed.data,
              textBlocks(parts, parsed.parentId),
            );
            if (folded == null) continue;
            if (folded !== parsed.data) parsed = { ...parsed, data: folded };
          }
          // Resolve whole-string `$file:/abs` tool args before store + paint so
          // present_artifact panes get the document (CallDynamicTool may not).
          if (parsed.type === 'tool_use' && parsed.input != null && expandFileRefs) {
            parsed = {
              ...parsed,
              input: expandToolInputFileRefs(parsed.input) as typeof parsed.input,
            };
          }
          // The live card, the phone, and the stored turn all read this event.
          parsed = maskEnvToolUseEvent(parsed);
          parts = applyAgentEvent(parts, parsed);
          if (parsed.type === 'stdout' || parsed.type === 'text_retract') {
            assistantText = partsToAssistantText(parts);
          }
          outbound.push(parsed);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        outbound.push({
          type: 'stderr',
          data: `sideboard: failed to parse agent output: ${detail}`,
        });
      }
    });
  };

  consume(streams.stdout, 'stdout');
  consume(streams.stderr, 'stderr');

  return (exit) => {
    outbound.flush();
    const finalized = finalizeParts(parts);
    const rawText = assistantText.trim() || partsToAssistantText(finalized);
    const text =
      thread.agent === 'brightsy' ? stripBrightsyNdjsonNoise(rawText) : rawText;
    const exitCode =
      thread.agent === 'brightsy'
        ? adjustBrightsyTurnExit(exit, text)
        : exit;
    onEvent({ type: 'exit', data: exitCode });
    return { exitCode, sessionId, assistantText: text, parts: finalized, usage };
  };
}
