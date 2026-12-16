import type { SettingsNavId } from '../components/SettingsModal';

/**
 * `sideboard://settings/<pane>`: the Lead links the pane where the person does
 * a step themselves (keys, sign-ins, approvals). Same pane ids as core's
 * `SETTINGS_PANES` (settings-control/registry.ts).
 */
const PANES = [
  'agents',
  'projects',
  'git',
  'issues',
  'remote',
  'notifications',
  'appearance',
  'cloud',
  'collaboration',
  'connectors',
  'environment',
  'advanced',
  'history',
] as const satisfies readonly SettingsNavId[];

const SETTINGS_RE = /^sideboard:\/\/settings\/([a-z-]+)\/?(?:[?#].*)?$/i;

export function parseSettingsLink(href: string): SettingsNavId | null {
  const match = SETTINGS_RE.exec(href.trim());
  const pane = match?.[1]?.toLowerCase();
  return pane && (PANES as readonly string[]).includes(pane) ? (pane as SettingsNavId) : null;
}

const OPEN_SETTINGS_EVENT = 'sideboard:open-settings';

/** A settings link was clicked in a chat. App opens the pane. */
export function requestOpenSettings(pane: SettingsNavId): void {
  window.dispatchEvent(new CustomEvent<SettingsNavId>(OPEN_SETTINGS_EVENT, { detail: pane }));
}

export function onOpenSettingsRequest(listener: (pane: SettingsNavId) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<SettingsNavId>).detail);
  window.addEventListener(OPEN_SETTINGS_EVENT, handler);
  return () => window.removeEventListener(OPEN_SETTINGS_EVENT, handler);
}
