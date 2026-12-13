/**
 * The Lead on the phone's Orchestration list: its row comes first (with the
 * sub-orchestrators that report to it), says it is the Lead, and carries the
 * role line the person wrote in Settings → Agents. Who the lead is lives in
 * `store/lead-agent.ts`; the phone never guesses from a title.
 */
import { loadLeadRole, resolveLeadAgent } from '../store/lead-agent.js';
import type { Thread } from '../types/thread.js';
import { phoneOrgRows, type PhoneOrgFields } from './phone-org-rows.js';
import { clip } from './phone-transcript.js';

/** One line on the phone; the full role stays in Settings. */
const PHONE_ROLE_MAX_CHARS = 160;

export interface PhoneLeadFields {
  /** The person's Lead: listed first and labeled "Lead". */
  lead?: true;
  /** The Lead's role, flattened to one line. Absent when not set. */
  role?: string;
}

export function phoneLeadRole(role: string): string {
  return clip(role.replace(/\s+/g, ' ').trim(), PHONE_ROLE_MAX_CHARS);
}

function leadFields(): PhoneLeadFields {
  const role = phoneLeadRole(loadLeadRole());
  return { lead: true, ...(role ? { role } : {}) };
}

/** Org rows (`phoneOrgRows`) with the Lead's tree first and the Lead row marked. */
export function phoneLeadOrgRows(threads: readonly Thread[]): Array<{ thread: Thread } & PhoneOrgFields & PhoneLeadFields> {
  const leadId = resolveLeadAgent(threads)?.id;
  const rows = phoneOrgRows(threads, leadId);
  return leadId ? rows.map((row) => (row.thread.id === leadId ? { ...row, ...leadFields() } : row)) : rows;
}
