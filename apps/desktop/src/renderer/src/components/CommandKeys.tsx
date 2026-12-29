import type { CommandFormState } from './command-form';

/**
 * Keys for this command alone. A saved value is never shown again; typing one
 * replaces it.
 */
export function CommandKeys({
  keys,
  onChange,
}: {
  keys: CommandFormState['keys'];
  onChange: (keys: CommandFormState['keys']) => void;
}) {
  const patch = (index: number, next: Partial<CommandFormState['keys'][number]>) =>
    onChange(keys.map((key, i) => (i === index ? { ...key, ...next } : key)));
  return (
    <div className="settings-field">
      Keys (optional)
      {keys.map((key, index) => (
        <div key={index} className="automation-key-row">
          <input
            className="settings-history-search automation-command-input"
            aria-label="Key name"
            value={key.name}
            readOnly={key.saved}
            onChange={(e) => patch(index, { name: e.target.value })}
            placeholder="NAME"
            spellCheck={false}
          />
          <input
            className="settings-history-search"
            aria-label={`Value of ${key.name || 'the key'}`}
            type="password"
            autoComplete="off"
            value={key.value}
            onChange={(e) => patch(index, { value: e.target.value })}
            placeholder={key.saved ? 'Saved. Type to replace' : 'Value'}
          />
          <button type="button" onClick={() => onChange(keys.filter((_, i) => i !== index))}>
            Remove
          </button>
        </div>
      ))}
      <div>
        <button type="button" onClick={() => onChange([...keys, { name: '', value: '', saved: false }])}>
          Add key
        </button>
      </div>
      <span className="settings-hint">
        Given to this command only, kept encrypted, and left out of anything it prints. No agent can set
        or read one.
      </span>
    </div>
  );
}
