import type { ReactNode } from 'react';

/** One Settings on/off row: title, hint, and a switch. */
export function SettingsSwitchRow(props: {
  title: string;
  hint: ReactNode;
  on: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="settings-section">
      <div className="settings-toggle-row">
        <div>
          <div className="settings-section-title">{props.title}</div>
          <p className="settings-hint">{props.hint}</p>
        </div>
        <button
          type="button"
          className={`settings-switch${props.on ? ' on' : ''}`}
          role="switch"
          aria-checked={props.on}
          aria-label={props.title}
          disabled={props.disabled}
          onClick={props.onToggle}
        >
          <span className="settings-switch-knob" />
        </button>
      </div>
    </div>
  );
}
