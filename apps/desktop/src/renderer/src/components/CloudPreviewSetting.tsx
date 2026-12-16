import type { AdvancedAppSettings } from '@sideboard-ai/core';

/** The "Try the cloud preview" guide: prerequisites, commands, Lock and destroy, limits. */
export const CLOUD_PREVIEW_DOCS = 'https://github.com/mattlevine/sideboard/blob/main/docs/cloud-preview.md';

/**
 * Settings → Advanced → Cloud workspaces (preview), off by default
 * (docs/system/self-hosted-cloud.md §9.4, §16). Every cloud surface on the
 * desktop asks this one question: Settings → Cloud, and Where: This Mac /
 * Cloud in New workspace. Core asks the same of the stored settings
 * (`cloudWorkspacesEnabled`).
 */
export function cloudPreviewOn(advanced: AdvancedAppSettings | undefined): boolean {
  return advanced?.cloudWorkspacesPreview === true;
}

export function CloudPreviewSetting(props: { on: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <div className="settings-section">
      <div className="settings-toggle-row">
        <div>
          <div className="settings-section-title">Cloud workspaces (preview)</div>
          <p className="settings-hint">
            Preview. Runs in your own Fly account; see{' '}
            <button type="button" className="settings-link" onClick={() => void window.sideboard.openExternal(CLOUD_PREVIEW_DOCS)}>
              the docs
            </button>{' '}
            for the security limits.
          </p>
        </div>
        <button
          type="button"
          className={`settings-switch${props.on ? ' on' : ''}`}
          role="switch"
          aria-checked={props.on}
          aria-label="Cloud workspaces (preview)"
          disabled={props.disabled}
          onClick={props.onToggle}
        >
          <span className="settings-switch-knob" />
        </button>
      </div>
    </div>
  );
}
