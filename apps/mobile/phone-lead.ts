/**
 * The Lead on the phone's Orchestration list. The Mac marks the Lead row
 * (`lead`, `role`, from `packages/core/src/remote/phone-lead.ts`) and lists it
 * first. These keep it first and labeled between sidebar pushes, and say when
 * there is no Lead yet.
 */

export type LeadRow = {
  id: string;
  title: string;
  lead?: boolean;
  role?: string;
  reportsTo?: string;
};

/** The name a row shows: "Lead" for the Lead, its title otherwise. */
export function phoneChatTitle(chat: Pick<LeadRow, 'title' | 'lead'>): string {
  return chat.lead ? 'Lead' : chat.title;
}

/** The Lead's row and the sub-orchestrators nested under it, moved to the top. Others keep their order. */
export function phoneLeadFirst<T extends LeadRow>(rows: readonly T[]): T[] {
  const at = rows.findIndex((row) => row.lead);
  if (at <= 0 || rows[at]!.reportsTo) return [...rows];
  let end = at + 1;
  while (end < rows.length && rows[end]!.reportsTo) end += 1;
  return [...rows.slice(at, end), ...rows.slice(0, at), ...rows.slice(end)];
}

/**
 * An opened orchestration chat goes to the top of the list, under the Lead.
 * A reply for the Lead's chat keeps its label and role if the reply left them out.
 */
export function phoneUpsertOrchestration<T extends LeadRow>(rows: readonly T[], chat: T): T[] {
  const prev = rows.find((row) => row.id === chat.id);
  const next =
    prev?.lead && !chat.lead
      ? { ...chat, lead: prev.lead, ...(prev.role && !chat.role ? { role: prev.role } : {}) }
      : chat;
  return phoneLeadFirst([next, ...rows.filter((row) => row.id !== chat.id)]);
}

/** The Orchestration list says there is no Lead yet (only when it is not filtered). */
export function phoneNoLeadYet(rows: readonly LeadRow[], query: string): boolean {
  return query.trim().length === 0 && !rows.some((row) => row.lead);
}
