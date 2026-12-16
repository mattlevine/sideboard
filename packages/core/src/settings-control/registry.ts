/**
 * The settings an orchestrator (the Lead) may read and, with the person's
 * answer, change (docs/system/safety.md "Settings the Lead changes").
 *
 * Declarative on purpose: one row per setting, each naming its Settings pane,
 * what it does in plain words, how to read it, and a **pure** transform that
 * returns the settings after the change, including what the Settings window
 * would reset or turn on with it (an agent switch resets the model; Public
 * address needs Assistants). The card is the diff of every row before and
 * after, so a dependent change is on the card, with its risk, and in the audit.
 * The approval is one save. Nothing here reads or writes a secret. Credentials
 * appear only in {@link credentialStatus}, as set / not set.
 */
import { loadAppSettings, type AppSettings } from '../store/app-settings.js';
import { SETTINGS_REGISTRY } from './registry-rows.js';
import type { SettingDef, SettingsPane, SettingValue } from './setting-types.js';

export * from './setting-types.js';
export { SETTINGS_REGISTRY };

const BY_KEY = new Map(SETTINGS_REGISTRY.map((d) => [d.key, d]));

export function findSetting(key: string): SettingDef | undefined {
  return BY_KEY.get(key.trim());
}

export type CoercedSetting = { ok: true; value: SettingValue } | { ok: false; error: string };

/** Coerce the agent's value to the setting's type (text in its stored form), or say what it takes. */
export function coerceSettingValue(def: SettingDef, raw: unknown): CoercedSetting {
  const fail = (error: string): CoercedSetting => ({ ok: false, error });
  if (def.kind === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const s = String(raw).trim().toLowerCase();
    if (['true', 'on', 'yes', '1'].includes(s)) return { ok: true, value: true };
    if (['false', 'off', 'no', '0'].includes(s)) return { ok: true, value: false };
    return fail(`${def.key} takes true or false.`);
  }
  if (def.kind === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n) || !Number.isInteger(n)) return fail(`${def.key} takes a whole number.`);
    if ((def.min != null && n < def.min) || (def.max != null && n > def.max)) {
      return fail(`${def.key} takes ${def.min}–${def.max}.`);
    }
    return { ok: true, value: n };
  }
  if (def.kind === 'enum') {
    const s = String(raw).trim().toLowerCase();
    const hit = def.values?.find((v) => v.toLowerCase() === s);
    return hit ? { ok: true, value: hit } : fail(`${def.key} takes one of: ${def.values?.join(', ')}.`);
  }
  const text = String(raw ?? '').trim();
  if (text.length > 120 || /[\r\n]/.test(text)) return fail(`${def.key} takes one short line.`);
  const stored = def.normalize ? def.normalize(text) : text;
  if (text && !stored) return fail(`${def.key}: "${text}" has nothing a branch name can use.`);
  return { ok: true, value: stored };
}

/** Every row's value and whether it was chosen, for diffing before and after a change. */
export type SettingSnapshot = Record<string, { value: SettingValue; explicit: boolean }>;

export function snapshotSettings(settings: AppSettings): SettingSnapshot {
  const out: SettingSnapshot = {};
  for (const def of SETTINGS_REGISTRY) {
    out[def.key] = { value: def.read(settings), explicit: def.explicit ? def.explicit(settings) : true };
  }
  return out;
}

export const sameSnapshotEntry = (a: SettingSnapshot[string] | undefined, b: SettingSnapshot[string] | undefined): boolean =>
  Boolean(a && b && a.value === b.value && a.explicit === b.explicit);

/**
 * Credentials and connections: whether each is set, never its value. The
 * person enters these on the pane named here, not through an agent.
 */
export type CredentialStatus = { label: string; pane: SettingsPane; status: 'set' | 'not set' };

export function credentialStatus(settings: AppSettings = loadAppSettings()): CredentialStatus[] {
  const i = settings.integrations;
  const has = (v: unknown) => (typeof v === 'string' && v.trim() ? 'set' : 'not set') as 'set' | 'not set';
  return [
    { label: 'Linear', pane: 'issues', status: has(i.linearApiKey) === 'set' || has(i.linearAccessToken) === 'set' ? 'set' : 'not set' },
    { label: 'AbleTime', pane: 'issues', status: has(i.abletimeAccessToken) },
    { label: 'GitHub personal access token', pane: 'git', status: has(i.githubPat) },
    { label: 'Slack app token', pane: 'remote', status: has(i.slackAppToken) },
    { label: 'Vercel token', pane: 'connectors', status: has(i.vercelToken) },
    { label: 'Supabase token', pane: 'connectors', status: has(i.supabaseAccessToken) },
    {
      label: `Environment variables (${Object.keys(settings.environment).length})`,
      pane: 'environment',
      status: Object.keys(settings.environment).length ? 'set' : 'not set',
    },
  ];
}
