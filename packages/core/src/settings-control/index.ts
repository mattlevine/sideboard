/**
 * The Lead reads, proposes, and guides settings; the person's answer applies them.
 * docs/system/safety.md "Settings the Lead changes".
 */
import { loadAppSettings } from '../store/app-settings.js';
import {
  credentialStatus,
  formatSettingValue,
  SETTINGS_REGISTRY,
  SETTING_SECTIONS,
  settingsPaneLink,
  type CredentialStatus,
  type SettingSection,
  type SettingValue,
} from './registry.js';
import { pendingSettingsRequest, readSettingsAudit, recoverSettingsRequests, type SettingsAuditEntry } from './requests.js';

export * from './registry.js';
export * from './requests.js';
export * from './guides.js';

export type SettingView = {
  key: string;
  section: SettingSection;
  label: string;
  description: string;
  short: string;
  value: SettingValue;
  shown: string;
  kind: string;
  /** False: it changes only with another setting, so set_setting refuses it. */
  writable: boolean;
  values?: readonly string[];
  range?: string;
  link: string;
};

export type SettingsReadView = {
  settings: SettingView[];
  /** Credentials and sign-ins: set or not set, never a value. Entered by the person on the linked pane. */
  credentials: Array<CredentialStatus & { link: string }>;
  /** The card this chat is waiting on, if any. */
  pending: { requestId: string; question: string; expiresAt: string } | null;
  /** This chat's latest requests and how the person decided them. */
  recent: Array<Pick<SettingsAuditEntry, 'at' | 'outcome' | 'note'> & { changes: string[] }>;
};

export function isSettingSection(value: unknown): value is SettingSection {
  return (SETTING_SECTIONS as readonly string[]).includes(value as string);
}

/** Every allowlisted setting (or one section) with its current value. Never a secret. */
export function readSettingsView(opts: { section?: SettingSection; chatId?: string } = {}): SettingsReadView {
  recoverSettingsRequests();
  const settings = loadAppSettings();
  const rows = SETTINGS_REGISTRY.filter((d) => !opts.section || d.section === opts.section).map((d) => {
    const value = d.read(settings);
    return {
      key: d.key,
      section: d.section,
      label: d.label,
      description: d.description,
      short: d.short,
      value,
      shown: formatSettingValue(d, value),
      kind: d.kind,
      writable: d.writable,
      ...(d.values ? { values: d.values } : {}),
      ...(d.kind === 'number' ? { range: `${d.min}–${d.max}` } : {}),
      link: settingsPaneLink(d.pane),
    };
  });
  const pending = opts.chatId ? pendingSettingsRequest(opts.chatId) : null;
  return {
    settings: rows,
    credentials: credentialStatus(settings).map((c) => ({ ...c, link: settingsPaneLink(c.pane) })),
    pending: pending ? { requestId: pending.id, question: pending.question.question, expiresAt: pending.expiresAt } : null,
    recent: opts.chatId
      ? readSettingsAudit({ chatId: opts.chatId, limit: 5 }).map((e) => ({
          at: e.at,
          outcome: e.outcome,
          ...(e.note ? { note: e.note } : {}),
          changes: e.changes.map((c) => `${c.key}: ${String(c.from)} → ${String(c.to)}${c.requested === false ? ' (follows)' : ''}`),
        }))
      : [],
  };
}
