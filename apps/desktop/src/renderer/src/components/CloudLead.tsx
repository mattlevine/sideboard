import { useState } from 'react';

/** What "Set up with your Lead" sends: the Lead follows the `cloud-preview` setup guide. */
export const CLOUD_SETUP_PROMPT =
  'Set up my cloud host with me. Check get_setup_guide id "cloud-preview" and walk me through it one step at a time: do every step you can yourself, and give me only what is mine to do (a login, a command to paste, the approval, sign-ins).';

/**
 * Opens the Lead's chat from Settings → Cloud. With `prompt`, it is sent first, as the person's message. A failure
 * keeps Settings open and says why.
 */
export function CloudLeadButton({ label, prompt, className, onOpenChat }: { label: string; prompt?: string; className: string; onOpenChat?: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function open() {
    setBusy(true);
    setError(null);
    try {
      const lead = await window.sideboard.ensureLeadAgent();
      if (prompt) await window.sideboard.sendToThread(lead.id, prompt);
      onOpenChat?.(lead.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  }
  return (
    <>
      <button type="button" className={className} disabled={busy} onClick={() => void open()}>
        {label}
      </button>
      {error ? <span className="settings-error">{error}</span> : null}
    </>
  );
}
