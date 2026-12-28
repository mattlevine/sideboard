/**
 * Copying this Mac's chats to the approved cloud host, as a setting the Lead may
 * ask to change (docs/system/safety.md "Settings the Lead changes"). The choice
 * lives in `~/.sideboard/cloud/mirror.json`, not in the app settings, so the row
 * stages it on the settings object and the card's one save writes it.
 */
import { copyingOn, startFromAgent, stopMirroring } from '../cloud/mac-mirror-settings.js';
import { macCloudDir, readMacCloudState } from '../cloud/mac-state.js';
import { saveAppSettings, type AppSettings } from '../store/app-settings.js';
import type { SettingDef } from './setting-types.js';

type Staged = AppSettings & { cloudCopy?: boolean };

const approvedHost = (): string | null => {
  try {
    return readMacCloudState().ownerBound?.entryId ?? null;
  } catch {
    return null;
  }
};

export const CLOUD_COPY_SETTING: SettingDef = {
  key: 'cloud.copyChats',
  section: 'cloud',
  pane: 'cloud',
  label: 'Copy chats to your cloud',
  short: 'chats copied to your cloud host',
  description:
    'Copies chats in projects not set to Keep on this Mac, encrypted, to the approved cloud host, so the phone reads them with this Mac off and the cloud can continue a turn, or start a chat the phone writes to (idle workspaces’ changed files go only after the person also allows it in the app). Off deletes the host’s copy.',
  kind: 'boolean',
  writable: true,
  read: (s) => {
    const staged = (s as Staged).cloudCopy;
    if (staged !== undefined) return staged;
    const host = approvedHost();
    return host !== null && copyingOn(macCloudDir(), host);
  },
  apply: (s, v) => ({ ...s, cloudCopy: v === true }) as Staged,
  unavailable: () => (approvedHost() ? null : 'This Mac has no approved cloud host, so there is nothing to copy to.'),
  host: approvedHost,
  risk: (from, to) =>
    from !== true && to === true
      ? 'Chats, tool output, changed files and env files, secrets included, are copied to your cloud host, and so are the git name and email you commit with in every copied project, even one with no chats. Whoever controls your Fly account or the host can read them.'
      : null,
};

/**
 * The card's one save: the app settings, then the copying choice for `host`.
 * `host` is the one the card recorded, and is there only when the card shows
 * this row: a row asked for that changes nothing is staged too, and writing it
 * would record a choice the person never saw.
 */
export function saveSettingsAndCloudCopy(next: AppSettings, host?: string): void {
  const { cloudCopy, ...settings } = next as Staged;
  saveAppSettings(settings);
  if (cloudCopy === undefined || !host) return;
  (cloudCopy ? startFromAgent : stopMirroring)(macCloudDir(), host);
}
