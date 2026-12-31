import { useEffect, useState } from 'react';
import type { CloudMirrorChange, CloudMirrorView, MacCloudStatus } from '@sideboard-ai/core';
import { idleNotice, MIRROR_NOTICE, MIRROR_PURPOSE, mirrorProjectsText } from './CloudMirror';
import { SiteLink } from './SiteLink';

/**
 * Three cards about copying to the cloud (docs/system/self-hosted-cloud.md
 * §25.7). The ask, once per approved host: the cloud continues only what is
 * copied to it, and nothing is copied until the person, told what goes, says
 * so. The notice, after the person confirmed an agent's card that turned
 * copying on: what goes and how to stop it, until they have seen it. And, with
 * copying on, the ask about idle workspaces (§25.3).
 */
export function NeedsYouCloudCopy({ status }: { status: MacCloudStatus | null }) {
  const card = status?.askToCopy === 'idle' ? 'idle' : status?.askToCopy ? 'ask' : status?.copyingNotice ? 'notice' : null;
  const [view, setView] = useState<CloudMirrorView | null>(null);
  const [answered, setAnswered] = useState<typeof card>(null);
  useEffect(() => {
    if (!card) return setAnswered(null);
    const reload = () => void window.sideboard.getCloudMirror?.().then(setView);
    reload();
    // What is copied is known only after a pass, which pushes no status: ask again while the card is up.
    const timer = setInterval(reload, 5000);
    return () => clearInterval(timer);
  }, [card, status]);
  if (!card || answered === card || !view) return null;
  const answer = (change: CloudMirrorChange) => {
    setAnswered(card);
    void window.sideboard.setCloudMirror(change).catch(() => setAnswered(null));
  };
  if (card === 'idle') {
    return (
      <section className="needs-you-connectors" aria-label="Copy idle workspaces to your cloud">
        <div className="connector-request cloud-approve">
          <div className="connector-request-text">
            <div>
              <strong>Let your cloud start idle chats?</strong>
            </div>
            <div className="settings-hint">{idleNotice(true)}</div>
            <div className="settings-hint">{mirrorProjectsText(view)}</div>
            <div className="settings-hint">
              Until you say yes, a message to an idle chat waits for this Mac. Stop copying or leave a project out in Settings → Cloud.{' '}
              <SiteLink page="cloudCopy">What is copied, in full</SiteLink>
            </div>
          </div>
          <div className="connector-request-actions">
            <button type="button" onClick={() => answer({ idle: false })}>
              Not now
            </button>
            <button type="button" className="primary" onClick={() => answer({ idle: true })}>
              Copy idle workspaces
            </button>
          </div>
        </div>
      </section>
    );
  }
  const ask = card === 'ask';
  return (
    <section className="needs-you-connectors" aria-label="Copy chats to your cloud">
      <div className="connector-request cloud-approve">
        <div className="connector-request-text">
          <div>
            <strong>{ask ? 'Your cloud can’t take over yet' : 'Your chats are now copied to your cloud'}</strong>
          </div>
          <div className="settings-hint">{ask ? MIRROR_PURPOSE : 'You confirmed your orchestrator’s card.'}</div>
          <div className="settings-hint">{MIRROR_NOTICE}</div>
          {ask ? <div className="settings-hint">{idleNotice(false)}</div> : null}
          <div className="settings-hint">{mirrorProjectsText(view)}</div>
          <div className="settings-hint">
            {ask
              ? 'Stop any time, or leave a project out first, in Settings → Cloud → Your chats in your cloud.'
              : 'To stop, press Stop and delete the copy here or in Settings → Cloud → Your chats in your cloud, or ask your orchestrator.'}{' '}
            <SiteLink page="cloudCopy">What is copied, in full</SiteLink>
          </div>
        </div>
        <div className="connector-request-actions">
          <button type="button" onClick={() => answer({ stop: true })}>
            {ask ? 'Not now' : 'Stop and delete the copy'}
          </button>
          <button type="button" className="primary" onClick={() => answer(ask ? { start: true } : { noticed: true })}>
            {ask ? 'Start copying' : 'OK'}
          </button>
        </div>
      </div>
    </section>
  );
}
