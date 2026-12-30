import { useCallback, useEffect, useState } from 'react';
import type { CloudMirrorView } from '@sideboard-ai/core';
import { useCloudStatus } from '../lib/cloud-status';
import '../styles/cloud-assistants.css';

/**
 * What goes up, said before anything does (docs/system/self-hosted-cloud.md §25.7, T14).
 * `connections`: the host takes connected tokens, so those are starred and left out too (§28).
 */
export const mirrorNotice = (connections: boolean): string =>
  'Your open chats are copied to your cloud host, so your phone can read them while this Mac is off and your cloud can continue a turn when this Mac sleeps: messages, tool output and agent session files. ' +
  'While a turn runs, that workspace’s changed files and unpushed commits are copied too. ' +
  `They can quote your code and anything a command printed, including secrets; only GitHub, Fly and Sprites tokens${connections ? ', and Vercel and Supabase tokens you have connected,' : ''} are starred out. ` +
  `The env files of those workspaces are copied too (.env files and what the workspace copies), with their secrets; GitHub, Fly and Sprites tokens, ${connections ? 'connected Vercel and Supabase tokens, ' : ''}VPN configs and private keys are left out. ` +
  'For every copied project, even one with no chats, the git name and email you commit with there are copied, so commits made in your cloud are yours. ' +
  'The copy is encrypted on the host’s disk, but whoever controls your Fly account or the host can read it. ' +
  'Archiving a chat, keeping its project on this Mac, or Lock my cloud deletes it.';

export const MIRROR_NOTICE = mirrorNotice(false);

/** Said before anything of an idle workspace's changes goes: nothing does until a yes (§25.3, T14). */
export const idleNotice = (copying: boolean): string =>
  'So that a message from your phone can also start an idle chat in your cloud, the changed files and unpushed commits of your open Claude and Codex workspaces are copied even when nothing is running in them. ' +
  (copying ? 'Their env files already are, with their secrets.' : 'Their env files go too, with their secrets.');

export function mirrorStatusText(view: Pick<CloudMirrorView, 'stopping' | 'chats' | 'syncedAt' | 'error'>): string {
  if (view.stopping) return 'Stopping: the copy is deleted when your cloud host is next reachable';
  if (view.error) return `Not mirroring: ${view.error}`;
  if (!view.syncedAt) return 'Waiting for your cloud host';
  return `${view.chats} ${view.chats === 1 ? 'chat' : 'chats'} · last sent ${new Date(view.syncedAt).toLocaleTimeString()}`;
}

/**
 * Which projects are copied, so that a list the host widened shows. Before the
 * yes the host has been asked nothing, so it is every project that could go.
 */
export function mirrorProjectsText(view: Pick<CloudMirrorView, 'on' | 'projects'>): string {
  const names = view.projects.filter((p) => !p.kept && (view.on ? p.reached : p.github)).map((p) => p.name);
  if (view.on) return names.length ? `Copied to your cloud: ${names.join(', ')}.` : 'No project is being copied yet.';
  return names.length ? `Start copying sends the open chats of these projects, if your GitHub App reaches them: ${names.join(', ')}.` : 'No project would be copied: none left has a GitHub remote.';
}

/**
 * Settings → Cloud → Your chats (F12). Off until the person has read what is
 * sent and started it. Each project has "Keep on this Mac": nothing of it, not
 * its name, goes to the cloud.
 */
export function CloudMirror() {
  const status = useCloudStatus();
  const [view, setView] = useState<CloudMirrorView | null>(null);
  const reload = useCallback(() => void window.sideboard.getCloudMirror?.().then(setView), []);
  useEffect(reload, [reload, status]);
  // What is copied is known only after a pass: keep the card current while it is open.
  useEffect(() => {
    const timer = setInterval(reload, 5000);
    return () => clearInterval(timer);
  }, [reload]);
  if (!view) return null;
  const change = (c: { start?: boolean; stop?: boolean; keep?: { path: string; kept: boolean }; seen?: string[]; idle?: boolean }) => void window.sideboard.setCloudMirror(c).then(setView);
  return (
    <div className="settings-section settings-section-card">
      <div className="settings-section-title">Your chats in your cloud</div>
      <p className="settings-hint">{mirrorNotice(status?.connections?.listed === true)}</p>
      <p className="settings-hint">{idleNotice(view.on)}</p>
      {view.on && !view.idle ? (
        <div className="settings-mac-row">
          <span className="settings-hint">Not copied yet: a message to an idle chat waits for this Mac.</span>
          <button type="button" onClick={() => change({ idle: true })}>
            Copy idle workspaces
          </button>
        </div>
      ) : null}
      <p className="settings-hint">Only projects your GitHub App reaches are copied. Keep on this Mac leaves a project out.</p>
      {view.stopping ? null : <p className="settings-hint">{mirrorProjectsText(view)}</p>}
      {view.envFiles.length ? (
        <>
          <div className="cloud-assistants-subtitle">Env files</div>
          <div className="settings-mac-list">
            {view.envFiles.map((w) => (
              <div key={w.workspaceId} className="settings-mac-row cloud-mirror-env">
                <span>
                  {w.project} · {w.title}
                </span>
                <span className="settings-hint">{w.sent.length ? `Sent: ${w.sent.join(', ')}` : 'None sent'}</span>
                {w.left.length ? <span className="settings-hint">Left out: {w.left.join('; ')}</span> : null}
              </div>
            ))}
          </div>
        </>
      ) : null}
      {view.firstSent.length ? (
        <div className="settings-mac-row" role="status">
          <span>Sent to your cloud for the first time: {view.firstSent.map((p) => p.name).join(', ')}.</span>
          <button type="button" onClick={() => change({ seen: view.firstSent.map((p) => p.path) })}>
            OK
          </button>
        </div>
      ) : null}
      <div className="settings-mac-list">
        {view.projects.map((p) => (
          <div key={p.path} className="settings-mac-row">
            <span>{p.name}</span>
            <label className="cloud-assistants-project">
              <input type="checkbox" checked={p.kept} onChange={() => change({ keep: { path: p.path, kept: !p.kept } })} />
              Keep on this Mac
            </label>
          </div>
        ))}
        <div className="settings-mac-row">
          <span className="settings-hint">{view.on || view.stopping ? mirrorStatusText(view) : 'Nothing has been sent.'}</span>
          {view.on ? (
            <button type="button" onClick={() => change({ stop: true })}>
              Stop and delete the copy
            </button>
          ) : (
            <button type="button" onClick={() => change({ start: true })}>
              Start copying
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
