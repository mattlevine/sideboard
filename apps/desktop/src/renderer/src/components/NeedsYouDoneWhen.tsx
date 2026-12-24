import { useState } from 'react';
import type { DoneWhenChoice } from '@sideboard-ai/core';

/** A Done-when row's answer: send the misses back to the worker, or accept the PR as is (no turn). */
export function NeedsYouDoneWhen({ chatId, at, onAnswered }: { chatId: string; at: string; onAnswered: () => void }) {
  const [chosen, setChosen] = useState<DoneWhenChoice | null>(null);
  const [error, setError] = useState('');

  async function answer(choice: DoneWhenChoice) {
    if (chosen) return;
    setChosen(choice);
    setError('');
    try {
      await window.sideboard.answerDoneWhen({ chatId, choice, at });
      onAnswered();
    } catch (err) {
      setChosen(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <div className="needs-you-actions needs-you-done-when">
        <button type="button" className="primary needs-you-approve" disabled={chosen != null} onClick={() => void answer('send-back')}>
          {chosen === 'send-back' ? 'Sending…' : 'Send back to fix'}
        </button>
        <button type="button" disabled={chosen != null} onClick={() => void answer('accept')}>
          Accept as is
        </button>
      </div>
      {error ? <p className="needs-you-error">{error}</p> : null}
    </>
  );
}
