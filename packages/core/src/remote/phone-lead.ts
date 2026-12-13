/**
 * The Lead on the phone's Orchestration list: its row comes first (with the
 * sub-orchestrators that report to it), says it is the Lead, and carries the
 * role line the person wrote in Settings → Agents. Who the lead is lives in
 * `store/lead-agent.ts`; the phone never guesses from a title.
 */
import { loadLeadRole, resolveLeadAgent } from '../store/lead-agent.js';
import type { Thread } from '../types/thread.js';
import type { PhoneOrgFields } from './phone-org-rows.js';

/** One line on the phone; the full role stays in Settings. */
const PHONE_ROLE_MAX_CHARS = 160;

export interface PhoneLeadFields {
  /** The person's Lead: listed first and labeled "Lead". */
  lead?: true;
  /** The Lead's role, flattened to one line. Absent when not set. */
  role?: string;
}

export function phoneLeadRole(role: string = loadLeadRole()): string {
  const line = role.replace(/\s+/g, ' ').trim();
  return line.length > PHONE_ROLE_MAX_CHARS ? `${line.slice(0, PHONE_ROLE_MAX_CHARS - 1).trimEnd()}…` : line;
}

function leadFields(role: string): PhoneLeadFields {
  const line = phoneLeadRole(role);
  return { lead: true, ...(line ? { role: line } : {}) };
}

/** Lead fields for one opened chat (an orchestration chat the phone opens). */
export function phoneLeadFieldsFor(thread: Pick<Thread, 'id'>): PhoneLeadFields {
  return resolveLeadAgent()?.id === thread.id ? leadFields(loadLeadRole()) : {};
}

/**
 * Org rows with the Lead's block (its row and the rows nested under it) moved
 * to the top and the Lead row marked. Everything else keeps its order. A lead
 * that is itself nested under another orchestrator is marked but not moved.
 */
export function phoneLeadFirst<R extends { thread: Thread } & PhoneOrgFields>(
  rows: readonly R[],
  threads: readonly Thread[],
): Array<R & PhoneLeadFields> {
  const leadId = resolveLeadAgent(threads)?.id;
  const at = leadId ? rows.findIndex((row) => row.thread.id === leadId) : -1;
  if (at < 0) return [...rows];
  const marked = { ...rows[at]!, ...leadFields(loadLeadRole()) };
  if (rows[at]!.reportsTo) return rows.map((row, i) => (i === at ? marked : row));
  let end = at + 1;
  while (end < rows.length && rows[end]!.reportsTo) end += 1;
  return [marked, ...rows.slice(at + 1, end), ...rows.slice(0, at), ...rows.slice(end)];
}
