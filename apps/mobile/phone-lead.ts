/**
 * The Lead on the phone's Orchestration list. The Mac marks the Lead row
 * (`lead`, `role`, from `packages/core/src/remote/phone-lead.ts`) and lists it
 * first. These keep it first and labeled between sidebar pushes, and say when
 * there is no Lead yet.
 */
import type { PhoneOrgRow } from './sidebar-filter';

export type LeadRow = PhoneOrgRow & { title: string; lead?: boolean; role?: string };

/** The name a row shows: "Lead" for the Lead, its title otherwise. */
export function phoneChatTitle(chat: Pick<LeadRow, 'title' | 'lead'>): string {
  return chat.lead ? 'Lead' : chat.title;
}

/** Listed row ids under `rootId` (itself included), by `reportsTo` ancestry, not by position. */
function subtreeIds(rows: readonly LeadRow[], rootId: string): Set<string> {
  const parentOf = new Map(rows.map((row) => [row.id, row.reportsTo] as const));
  const inside = new Set<string>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (let id: string | undefined = row.id; id && !seen.has(id); id = parentOf.get(id)) {
      seen.add(id);
      if (id === rootId) {
        inside.add(row.id);
        break;
      }
    }
  }
  return inside;
}

/** The top-level listed row `id` sits under (itself when it reports to no listed row). */
function topOf(rows: readonly LeadRow[], id: string): string {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const seen = new Set<string>();
  let at = id;
  for (let parent = byId.get(at)?.reportsTo; parent && byId.has(parent) && !seen.has(parent); parent = byId.get(at)?.reportsTo) {
    seen.add(at);
    at = parent;
  }
  return at;
}

/** `rootId` and every row under it, moved to the top in their current order. Others keep theirs. */
function subtreeFirst<T extends LeadRow>(rows: readonly T[], rootId: string): T[] {
  const inside = subtreeIds(rows, rootId);
  return [...rows.filter((row) => inside.has(row.id)), ...rows.filter((row) => !inside.has(row.id))];
}

/** The Lead's row and the sub-orchestrators under it, moved to the top. A Lead nested under another orchestrator stays put. */
export function phoneLeadFirst<T extends LeadRow>(rows: readonly T[]): T[] {
  const lead = rows.find((row) => row.lead);
  return lead && topOf(rows, lead.id) === lead.id ? subtreeFirst(rows, lead.id) : [...rows];
}

/**
 * An opened orchestration chat goes to the top of the list with the
 * orchestrator tree it belongs to, under the Lead. The Mac sends it as its
 * list row (nesting and Lead mark included), so it replaces the row as is.
 */
export function phoneUpsertOrchestration<T extends LeadRow>(rows: readonly T[], chat: T): T[] {
  const placed = rows.some((row) => row.id === chat.id) ? rows.map((row) => (row.id === chat.id ? chat : row)) : [chat, ...rows];
  return phoneLeadFirst(subtreeFirst(placed, topOf(placed, chat.id)));
}

/**
 * The Orchestration list says there is no Lead yet: only when the Mac says it
 * has Leads (`leadSupported`; an older Mac never marks one), none is marked,
 * and the list is not filtered.
 */
export function phoneNoLeadYet(rows: readonly LeadRow[], query: string, leadSupported: boolean): boolean {
  return leadSupported && query.trim().length === 0 && !rows.some((row) => row.lead);
}
