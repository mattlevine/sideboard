import { useEffect, useMemo, useState } from 'react';
import type { AgentDecision } from '@sideboard-ai/core';

function decisionFields(decision: AgentDecision): NonNullable<AgentDecision['fields']> {
  return (decision.fields ?? []).filter((field) => field.name.trim() && field.label.trim());
}

function decisionSummary(reason: string, decision: AgentDecision): string {
  const text = decision.summary?.replace(/\s+/g, ' ').trim() ?? '';
  if (!text) return '';
  if (text === decision.title.trim()) return '';
  if (reason.includes(text)) return '';
  return text;
}

function fieldDomId(decisionId: string, name: string): string {
  return `needs-you-field-${`${decisionId}-${name}`.replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

export function NeedsYouDecision({
  decision,
  reason,
  busy,
  onSubmit,
}: {
  decision: AgentDecision;
  reason: string;
  busy: boolean;
  onSubmit: (fields?: Array<{ label: string; value: string }>) => void;
}) {
  const fields = decision.kind === 'schema' ? decisionFields(decision) : [];
  const fieldsKey = useMemo(() => {
    const rows = decision.kind === 'schema' ? decisionFields(decision) : [];
    return rows
      .map((field) =>
        [
          field.name,
          field.label,
          field.type ?? '',
          field.required ? '1' : '0',
          field.value ?? '',
          (field.options ?? []).join('\u0002'),
        ].join('\u0001'),
      )
      .join('\u0003');
  }, [decision]);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const next: Record<string, string> = {};
    for (const field of fields) next[field.name] = field.value ?? '';
    return next;
  });
  useEffect(() => {
    const rows = decision.kind === 'schema' ? decisionFields(decision) : [];
    const next: Record<string, string> = {};
    for (const field of rows) next[field.name] = field.value ?? '';
    setValues(next);
  }, [decision, fieldsKey]);
  const summary = decisionSummary(reason, decision);
  const omitted = (decision.omitted ?? []).map((label) => label.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const omittedShown = omitted.slice(0, 12);
  const omittedRest = omitted.length - omittedShown.length;
  // A schema decision whose fields did not come through: ask for a written
  // answer instead of a bare Submit that would tell the agent "submitted".
  const noFields = decision.kind === 'schema' && fields.length === 0;
  const [answer, setAnswer] = useState('');
  const ready = noFields
    ? Boolean(answer.trim())
    : fields.every((field) => !field.required || (values[field.name] ?? '').trim());
  const label = decision.kind === 'artifact' ? 'Acknowledge' : 'Submit';

  function setValue(name: string, next: string) {
    setValues((prev) => ({ ...prev, [name]: next }));
  }

  function submit() {
    if (!ready || busy) return;
    if (noFields) {
      onSubmit([{ label: 'Answer', value: answer.trim() }]);
      return;
    }
    if (fields.length === 0) {
      onSubmit();
      return;
    }
    onSubmit(fields.map((field) => ({ label: field.label, value: values[field.name] ?? '' })));
  }

  return (
    <div className="needs-you-actions">
      {summary ? <p className="needs-you-detail">{summary}</p> : null}
      {fields.map((field) => {
        const current = values[field.name] ?? '';
        const inputId = fieldDomId(decision.id, field.name);
        const choice = Boolean(field.options?.length) || field.type === 'boolean';
        return (
          <div key={field.name} className="needs-you-question">
            <label className="needs-you-choice-label" htmlFor={choice ? undefined : inputId}>
              {field.label}
              {field.required ? <span className="needs-you-choice-desc"> Required</span> : null}
            </label>
            {field.options?.length ? (
              <div className="needs-you-choices" role="group" aria-label={field.label}>
                {field.options.map((option) => {
                  const selected = current === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      className={`needs-you-choice${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setValue(field.name, option)}
                    >
                      <span className="needs-you-choice-label">{option}</span>
                    </button>
                  );
                })}
              </div>
            ) : field.type === 'boolean' ? (
              <div className="needs-you-decisions" role="group" aria-label={field.label}>
                {(
                  [
                    ['true', 'Yes'],
                    ['false', 'No'],
                  ] as const
                ).map(([value, name]) => {
                  const selected = current === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`needs-you-decision${selected ? ' is-selected' : ''}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setValue(field.name, value)}
                    >
                      {name}
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                id={inputId}
                className="needs-you-note"
                value={current}
                disabled={busy}
                placeholder={field.required ? 'Required' : ''}
                aria-label={field.label}
                inputMode={field.type === 'number' || field.type === 'integer' ? 'numeric' : 'text'}
                autoComplete="off"
                onChange={(e) => setValue(field.name, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
            )}
          </div>
        );
      })}
      {noFields ? (
        <>
          <p className="needs-you-detail">This form’s fields did not come through. Answer in your own words, or open the chat.</p>
          <textarea
            className="needs-you-note"
            value={answer}
            disabled={busy}
            rows={3}
            placeholder="Your answer"
            aria-label={`Answer for ${decision.title}`}
            onChange={(e) => setAnswer(e.target.value)}
          />
        </>
      ) : null}
      {omittedShown.length ? (
        <p className="needs-you-detail">
          Not shown here: {omittedShown.join(', ')}
          {omittedRest > 0 ? ` and ${omittedRest} more` : ''}.
        </p>
      ) : null}
      <button type="button" className="primary needs-you-approve" disabled={busy || !ready} onClick={submit}>
        {label}
      </button>
    </div>
  );
}
