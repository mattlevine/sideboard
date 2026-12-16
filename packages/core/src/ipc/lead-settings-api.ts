/** The Lead's settings changes reaching open windows (docs/system/safety.md "Settings the Lead changes"). */
export interface LeadSettingsIpc {
  /** Settings changed outside the Settings window: a card the person answered. Payload: the setting keys. */
  onAppSettingsChanged(listener: (keys: string[]) => void): () => void;
}
