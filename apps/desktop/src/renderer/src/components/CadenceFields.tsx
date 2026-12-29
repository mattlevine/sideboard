import type { CadenceForm } from './automation-form';

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** The fields under Cadence: when, interval, days and time, cron, timezone. */
export function CadenceFields({
  form,
  everyOptions,
  onChange,
}: {
  form: CadenceForm;
  everyOptions: readonly string[];
  onChange: (patch: Partial<CadenceForm>) => void;
}) {
  const options = everyOptions.includes(form.every) ? everyOptions : [form.every, ...everyOptions];
  return (
    <>
      {form.kind === 'once' && (
        <label className="settings-field">
          When
          <input
            className="settings-history-search"
            type="datetime-local"
            value={form.atLocal}
            onChange={(e) => onChange({ atLocal: e.target.value })}
          />
        </label>
      )}
      {form.kind === 'every' && (
        <label className="settings-field">
          Interval
          <select className="settings-select" value={form.every} onChange={(e) => onChange({ every: e.target.value })}>
            {options.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </label>
      )}
      {form.kind === 'weekly' && (
        <>
          <label className="settings-field">
            Time
            <input
              className="settings-history-search"
              type="time"
              value={form.time}
              onChange={(e) => onChange({ time: e.target.value })}
            />
          </label>
          <div className="settings-field">
            Days
            <div className="automation-day-row" role="group" aria-label="Days">
              {WEEKDAY_LABELS.map((label, day) => (
                <button
                  key={label}
                  type="button"
                  className={form.days.includes(day) ? 'is-on' : ''}
                  aria-pressed={form.days.includes(day)}
                  onClick={() =>
                    onChange({
                      days: form.days.includes(day)
                        ? form.days.filter((value) => value !== day)
                        : [...form.days, day],
                    })
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="automation-day-presets">
              <button type="button" className="settings-inline-btn" onClick={() => onChange({ days: [0, 1, 2, 3, 4, 5, 6] })}>
                Daily
              </button>
              <button type="button" className="settings-inline-btn" onClick={() => onChange({ days: [1, 2, 3, 4, 5] })}>
                Weekdays
              </button>
              <button type="button" className="settings-inline-btn" onClick={() => onChange({ days: [0, 6] })}>
                Weekends
              </button>
            </div>
          </div>
        </>
      )}
      {form.kind === 'cron' && (
        <label className="settings-field">
          Cron (5-field)
          <input
            className="settings-history-search"
            value={form.cron}
            onChange={(e) => onChange({ cron: e.target.value })}
            placeholder="0 9 * * *"
            spellCheck={false}
          />
        </label>
      )}
      {(form.kind === 'cron' || form.kind === 'weekly') && (
        <label className="settings-field">
          Timezone
          <input
            className="settings-history-search"
            value={form.tz}
            onChange={(e) => onChange({ tz: e.target.value })}
            placeholder="America/Los_Angeles"
            spellCheck={false}
          />
        </label>
      )}
    </>
  );
}
