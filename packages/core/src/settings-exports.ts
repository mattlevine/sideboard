/** The person's send paths and the Lead's settings control (docs/system/safety.md "Settings the Lead changes"). */
export { recordPersonGitButton, recordPersonSend } from './store/person-send.js';
export {
  isSettingsPane,
  onSettingsApplied,
  settingsPaneLink,
  SETTINGS_PANES,
  writeConnectorStatusSnapshot,
  type SettingsAppliedEvent,
  type SettingsPane,
} from './settings-control/index.js';
