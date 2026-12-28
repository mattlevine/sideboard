/** Types and panes for the settings the Lead may change (registry.ts). */
import type { AppSettings } from '../store/app-settings.js';

/** Settings panes a deep link can open: `sideboard://settings/<pane>`. Matches the desktop's SettingsNavId. */
export const SETTINGS_PANES = [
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
] as const;

export type SettingsPane = (typeof SETTINGS_PANES)[number];

export function isSettingsPane(value: unknown): value is SettingsPane {
  return (SETTINGS_PANES as readonly string[]).includes(value as string);
}

export function settingsPaneLink(pane: SettingsPane): string {
  return `sideboard://settings/${pane}`;
}

/** Sections group settings for `get_settings({ section })`. */
export const SETTING_SECTIONS = ['appearance', 'notifications', 'agents', 'git', 'advanced', 'assistants', 'cloud'] as const;
export type SettingSection = (typeof SETTING_SECTIONS)[number];

export type SettingValue = string | number | boolean;

export type SettingDef = {
  /** Stable id the agent passes (`appearance.theme`). */
  key: string;
  section: SettingSection;
  pane: SettingsPane;
  /** The label on the Settings pane. */
  label: string;
  /** What it does, in plain words. */
  description: string;
  /** A few words for a line on a card that changes several settings. */
  short: string;
  kind: 'boolean' | 'enum' | 'number' | 'text';
  values?: readonly string[];
  min?: number;
  max?: number;
  /**
   * False: shown and diffed (it can change as a consequence of another
   * setting, such as the model an agent switch resets) but `set_setting`
   * refuses it.
   */
  writable: boolean;
  read: (settings: AppSettings) => SettingValue;
  /**
   * False while the default applies (nothing stored). Choosing the current
   * default then still counts as a change (default → chosen), so a guide step
   * that needs a choice can finish.
   */
  explicit?: (settings: AppSettings) => boolean;
  /** Why it cannot be changed right now (nothing there to change), or null. */
  unavailable?: () => string | null;
  /** The cloud host a change acts on. The card records it: answered under another host, it is stale. */
  host?: () => string | null;
  /** Pure: the settings after this change, with whatever the Settings window resets or turns on with it. */
  apply: (settings: AppSettings, value: SettingValue) => AppSettings;
  /** Text only: the stored form, shown on the card before it is approved. */
  normalize?: (text: string) => string;
  /**
   * The risk the card names, when this change widens access, spends money,
   * or quiets a failure signal. Null for an ordinary change.
   */
  risk?: (from: SettingValue, to: SettingValue) => string | null;
};

const onOff = (v: SettingValue) => (v === true ? 'on' : v === false ? 'off' : String(v));

/** A value as the card and the audit log show it. */
export function formatSettingValue(def: SettingDef, value: SettingValue): string {
  if (def.kind === 'boolean') return onOff(value);
  if (def.kind === 'text') return value === '' ? '(empty)' : String(value);
  return String(value);
}

