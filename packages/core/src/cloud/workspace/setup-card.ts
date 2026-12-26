import { applyAgentEvent } from '../../agents/message-parts.js';
import type { AgentEvent, MessagePart } from '../../types/thread.js';
import type { SetupRun } from './setup.js';

/** A failed setup as a command card at the top of the reply, where the person reads what happened (C5). */
export function setupCard(run: SetupRun, onEvent: (event: AgentEvent) => void): MessagePart[] {
  const id = `setup-${run.id}`;
  const how = run.outcome === 'timed-out' ? 'timed out after 15 minutes' : `failed${run.exitCode === null ? '' : ` (exit ${run.exitCode})`}`;
  const events: AgentEvent[] = [
    { type: 'tool_use', id, name: 'Bash', input: { command: run.command || '(setup)', description: `Workspace setup ${how}` } },
    { type: 'tool_result', id, content: run.tail || how, isError: true },
  ];
  for (const event of events) onEvent(event);
  return events.reduce<MessagePart[]>((parts, event) => applyAgentEvent(parts, event), []);
}
