import { SettingsSwitchRow } from './SettingsSwitchRow';

export function ComputerUseSetting(props: {
  on: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <SettingsSwitchRow
      title="Computer use"
      hint="Let an agent screenshot, click, and type on this Mac to test a running app, including how the screen looks. Off by default. Turning this on asks macOS to allow Sideboard to control this Mac and record the screen. Allow Sideboard. This is not design mode."
      {...props}
    />
  );
}
