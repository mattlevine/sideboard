import { useState } from 'react';

export type ToolPermissionPrompt = {
  id: string;
  title: string;
  detail: string;
  path?: string;
  allowSession: boolean;
  sessionLabel?: string;
  defaultToNo?: boolean;
};

/** Read a permission block even before the desktop has rebuilt core's type declarations. */
export function toolPermissionFromThread(thread: {
  agentBlock?: unknown;
}): ToolPermissionPrompt | null {
  const block = thread.agentBlock as
    | { source?: string; permission?: ToolPermissionPrompt }
    | null
    | undefined;
  const prompt = block?.source === 'permission' ? block.permission : undefined;
  if (!prompt?.id || !prompt.title) return null;
  return prompt;
}

/**
 * Allow / Deny for a tool the agent cannot run until the user decides.
 * The turn stays open; the click resolves Claude's permission callback.
 * `compact` is the Home list: buttons only, because the card already shows why.
 */
export function ToolPermissionBar({
  prompt,
  compact = false,
  onSettled,
}: {
  prompt: ToolPermissionPrompt;
  compact?: boolean;
  onSettled?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const answer = (decision: 'allow' | 'deny' | 'allow_session') => {
    if (busy) return;
    setBusy(true);
    setError('');
    let settled = false;
    void window.sideboard
      .answerToolPermission(prompt.id, decision)
      .then((ok) => {
        if (!ok) {
          setError('That request already finished.');
          return;
        }
        settled = true;
        onSettled?.();
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!settled || !compact) setBusy(false);
      });
  };
  const denyFirst = prompt.defaultToNo === true;
  const denyClass = compact
    ? `needs-you-decision${denyFirst ? ' is-primary' : ''}`
    : 'plan-question-option';
  const allowClass = compact
    ? `needs-you-decision${denyFirst ? '' : ' is-primary'}`
    : 'plan-question-option selected';
  const sessionClass = compact ? 'needs-you-choice' : 'plan-question-option';
  const deny = (
    <button
      key="deny"
      type="button"
      className={denyClass}
      disabled={busy}
      onClick={() => answer('deny')}
    >
      Deny
    </button>
  );
  const allow = (
    <button
      key="allow"
      type="button"
      className={allowClass}
      disabled={busy}
      onClick={() => answer('allow')}
    >
      Allow
    </button>
  );
  const session = prompt.allowSession ? (
    <button
      type="button"
      className={sessionClass}
      disabled={busy}
      onClick={() => answer('allow_session')}
    >
      {prompt.sessionLabel || 'Allow for this session'}
    </button>
  ) : null;
  const pair = (
    <>
      {denyFirst ? deny : allow}
      {denyFirst ? allow : deny}
    </>
  );
  if (compact) {
    return (
      <div className="needs-you-actions" role="group" aria-label="Permission">
        <div className="needs-you-decisions">{pair}</div>
        {session}
        {error ? <p className="needs-you-error">{error}</p> : null}
      </div>
    );
  }
  return (
    <div className="plan-questions" role="group" aria-label="Permission">
      <div className="plan-questions-header">
        <div className="plan-questions-title-row">
          <span className="plan-questions-title">Permission</span>
          <span className="plan-questions-awaiting">Awaiting response</span>
        </div>
      </div>
      <div className="plan-question-card">
        <div className="plan-question-text">{prompt.title}</div>
        {prompt.detail ? <div className="plan-question-text permission-detail">{prompt.detail}</div> : null}
        {prompt.path ? <div className="plan-question-text">{prompt.path}</div> : null}
        <div className="plan-question-options">
          {pair}
          {session}
        </div>
        {error ? <div className="plan-question-text">{error}</div> : null}
      </div>
    </div>
  );
}
