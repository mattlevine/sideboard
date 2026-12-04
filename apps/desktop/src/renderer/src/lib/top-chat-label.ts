import { useSyncExternalStore } from 'react';
import {
  applyTopChatLabel,
  setTopChatLabel,
  subscribeTopChatLabel,
  topChatLabel,
  topChatLabelId,
} from '@sideboard/org-tree';

export { applyTopChatLabel, setTopChatLabel, topChatLabel };

let synced = false;

/** Load Settings → Advanced `topChatLabel` once; SettingsModal sets it live after that. */
function syncFromSettings(): void {
  if (synced || typeof window === 'undefined' || !window.sideboard?.getAppSettings) return;
  synced = true;
  void window.sideboard
    .getAppSettings()
    .then((s) => setTopChatLabel(s.advanced?.topChatLabel))
    .catch(() => {});
}

/** Name of the top org-chart chat ("Chief of Staff" by default); re-renders when it changes. */
export function useTopChatLabel(): string {
  syncFromSettings();
  useSyncExternalStore(subscribeTopChatLabel, topChatLabelId, topChatLabelId);
  return topChatLabel();
}
