import type { AdvancedAppSettings, AppTheme } from '@sideboard-ai/core';
import { isAppTheme, resolveAppTheme } from '@sideboard/app-theme';
import { THEME_OPTIONS } from '../lib/app-theme';
import {
  CHAT_TEXT_SCALE_OPTIONS,
  isChatTextScale,
  resolveChatTextScale,
} from '../lib/chat-text-scale';

function SwatchWindow({ dark }: { dark?: boolean }) {
  return (
    <span className={`theme-swatch-window${dark ? ' is-dark' : ''}`}>
      <span className="theme-swatch-side" />
      <span className="theme-swatch-main">
        <span className="theme-swatch-line" />
        <span className="theme-swatch-line is-short" />
        <span className="theme-swatch-dot" />
      </span>
    </span>
  );
}

/** A small window drawn in one theme's colors (System: light, right half dark). */
function ThemeSwatch({ theme }: { theme: AppTheme }) {
  return (
    <span className={`theme-swatch is-${theme}`} aria-hidden>
      <SwatchWindow dark={theme === 'dark'} />
      {theme === 'system' ? <SwatchWindow dark /> : null}
    </span>
  );
}

/** Settings → Appearance: Theme and chat text size. */
export function AppearanceSettings(props: {
  advanced: AdvancedAppSettings;
  busy: boolean;
  onPatch: (patch: Partial<AdvancedAppSettings>) => void;
}) {
  const { advanced, busy, onPatch } = props;
  const theme = resolveAppTheme(advanced.theme);
  return (
    <div className="settings-body">
      <p className="settings-lead">How Sideboard looks on this Mac.</p>

      <div className="settings-section">
        <div className="settings-section-title" id="settings-theme-label">
          Theme
        </div>
        <p className="settings-hint">System follows macOS Light and Dark.</p>
        <div className="theme-picker" role="radiogroup" aria-labelledby="settings-theme-label">
          {THEME_OPTIONS.map((opt) => {
            const selected = theme === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`theme-option${selected ? ' selected' : ''}`}
                disabled={busy}
                onClick={() => {
                  if (!selected && isAppTheme(opt.value)) onPatch({ theme: opt.value });
                }}
              >
                <ThemeSwatch theme={opt.value} />
                <span className="theme-option-label">{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="settings-section">
        <div className="settings-section-title">Chat text size</div>
        <p className="settings-hint">Chat and composer text, relative to the sidebar.</p>
        <div className="settings-key-row" style={{ marginTop: '0.5rem', gap: '0.75rem' }}>
          <label className="settings-hint" htmlFor="chat-text-scale">
            Size
          </label>
          <select
            id="chat-text-scale"
            value={String(resolveChatTextScale(advanced.chatTextScale))}
            disabled={busy}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (!isChatTextScale(v)) return;
              onPatch({ chatTextScale: v });
            }}
          >
            {CHAT_TEXT_SCALE_OPTIONS.map((opt) => (
              <option key={opt.value} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
