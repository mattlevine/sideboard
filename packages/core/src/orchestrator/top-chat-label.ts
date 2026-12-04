/**
 * The one place that names the top of the org chart (the chat flagged
 * `chiefOfStaff`). The name is not final, so it is a setting
 * (`advanced.topChatLabel`, a dev-only Settings → Advanced picker) and every
 * user-facing mention routes through here. Copy is authored with the default
 * name ("Chief of Staff") and rewritten by `applyTopChatLabel`.
 *
 * Browser-safe: no fs. The renderer sets the current id from app settings;
 * Node callers set it from `loadAppSettings()` via `refreshTopChatLabel`
 * (store/chief-of-staff.ts).
 */

export const TOP_CHAT_LABELS = {
  'chief-of-staff': 'Chief of Staff',
  'chief-orchestrator': 'Chief Orchestrator',
  sideboard: 'Sideboard',
} as const;

export type TopChatLabelId = keyof typeof TOP_CHAT_LABELS;

export const DEFAULT_TOP_CHAT_LABEL: TopChatLabelId = 'chief-of-staff';

export const TOP_CHAT_LABEL_IDS = Object.keys(TOP_CHAT_LABELS) as TopChatLabelId[];

export function isTopChatLabelId(v: unknown): v is TopChatLabelId {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(TOP_CHAT_LABELS, v);
}

let current: TopChatLabelId = DEFAULT_TOP_CHAT_LABEL;
const listeners = new Set<() => void>();

/** Set the active label (unknown values fall back to the default). */
export function setTopChatLabel(id: unknown): TopChatLabelId {
  const next = isTopChatLabelId(id) ? id : DEFAULT_TOP_CHAT_LABEL;
  if (next !== current) {
    current = next;
    for (const fn of listeners) fn();
  }
  return current;
}

export function topChatLabelId(): TopChatLabelId {
  return current;
}

export function subscribeTopChatLabel(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Display name: "Chief of Staff", "Chief Orchestrator", or "Sideboard". */
export function topChatLabel(id: TopChatLabelId = current): string {
  return TOP_CHAT_LABELS[id];
}

/**
 * Rewrite copy authored with "Chief of Staff". A proper name ("Sideboard")
 * drops the article: "the Chief of Staff" → "Sideboard".
 */
export function applyTopChatLabel(text: string, id: TopChatLabelId = current): string {
  if (id === DEFAULT_TOP_CHAT_LABEL) return text;
  const label = TOP_CHAT_LABELS[id];
  const noArticle = id === 'sideboard';
  return text
    .replace(/\b(the|The) Chief of Staff\b/g, (_m, the: string) => (noArticle ? label : `${the} ${label}`))
    .replace(/\bChief of Staff\b/g, label);
}
