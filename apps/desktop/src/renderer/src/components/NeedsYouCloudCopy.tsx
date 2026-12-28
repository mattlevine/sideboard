import { useEffect, useState } from 'react';
import type { CloudMirrorChange, CloudMirrorView, MacCloudStatus } from '@sideboard-ai/core';
import { MIRROR_NOTICE, mirrorProjectsText } from './CloudMirror';

/**
 * Said once (docs/system/self-hosted-cloud.md §25.7): a cloud host approved
 * before approving started copying has it started by the update, and the person
 * is told, with how to stop it. It stays until they answer.
 */
export function NeedsYouCloudCopy({ status }: { status: MacCloudStatus | null }) {
  const notice = status?.copyingNotice === true;
  const [view, setView] = useState<CloudMirrorView | null>(null);
  const [answered, setAnswered] = useState(false);
  useEffect(() => {
    if (!notice) return setAnswered(false);
    void window.sideboard.getCloudMirror?.().then(setView);
  }, [notice]);
  if (!notice || answered || !view) return null;
  const answer = (change: CloudMirrorChange) => {
    setAnswered(true);
    void window.sideboard.setCloudMirror(change).catch(() => setAnswered(false));
  };
  return (
    <section className="needs-you-connectors" aria-label="Copying chats to your cloud">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>Your chats are now copied to your cloud</strong>
          </div>
          <div className="settings-hint">
            An update starts this for your approved cloud host, so it can continue a turn when this Mac sleeps. To stop it, press Stop copying here or in
            Settings → Cloud → Your chats in your cloud, where Keep on this Mac leaves a project out.
          </div>
          <div className="settings-hint">{MIRROR_NOTICE}</div>
          <div className="settings-hint">{mirrorProjectsText(view)}</div>
        </div>
        <div className="connector-request-actions">
          <button type="button" onClick={() => answer({ stop: true })}>
            Stop copying
          </button>
          <button type="button" className="primary" onClick={() => answer({ noticed: true })}>
            OK
          </button>
        </div>
      </div>
    </section>
  );
}
