/** The person's send paths and the Lead's settings control (docs/system/safety.md "Settings the Lead changes"). */
export { recordPersonGitButton, recordPersonSend } from './store/person-send.js';
export { answerDoneWhen, type DoneWhenAnswer, type DoneWhenChoice } from './review/done-when-answer.js';
export { fromPerson } from './store/person-turn.js';
export { resolveCreateFirstPrompt } from './threads/implied-first-prompt.js';
export {
  isSettingsPane,
  onSettingsOutcome,
  settingsPaneLink,
  SETTINGS_PANES,
  writeConnectorStatusSnapshot,
  type SettingsOutcomeEvent,
  type SettingsPane,
} from './settings-control/index.js';
