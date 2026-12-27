import { useEffect, useState } from 'react';
import type { CloudMirrorView, MacCloudStatus } from '@sideboard-ai/core';
import { MIRROR_NOTICE, mirrorProjectsText } from './CloudMirror';

/**
 * Asked once per approved cloud host (docs/system/self-hosted-cloud.md §25.7):
 * the cloud continues only what is copied to it, and nothing is copied until
 * the person, told what goes, says so here or in Settings → Cloud.
 */
export function NeedsYouCloudCopy({ status }: { status: MacCloudStatus | null }) {
  const ask = status?.askToCopy === true;
  const [view, setView] = useState<CloudMirrorView | null>(null);
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    if (!ask) return setAnswered(false);
    void window.sideboard.getCloudMirror?.().then(setView);
  }, [ask]);
  if (!ask || answered || !view) return null;
  const answer = (change: { start?: boolean; stop?: boolean }) => {
    setAnswered(true);
    void window.sideboard.setCloudMirror(change).catch(() => setAnswered(false));
  };
  return (
    <section className="needs-you-connectors" aria-label="Copy chats to your cloud">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>Your cloud can’t take over yet</strong>
          </div>
          <div className="settings-hint">
            When this Mac sleeps or goes offline, your cloud continues only what is copied to it, and nothing is copied yet.
          </div>
          <div className="settings-hint">{MIRROR_NOTICE}</div>
          <div className="settings-hint">
            {mirrorProjectsText(view)} To leave a project out, use Settings → Cloud → Your chats in your cloud first.
          </div>
        </div>
        <div className="connector-request-actions">
          <button type="button" onClick={() => answer({ stop: true })}>
            Not now
          </button>
          <button type="button" className="primary" onClick={() => answer({ start: true })}>
            Start copying
          </button>
        </div>
      </div>
    </section>
  );
}
