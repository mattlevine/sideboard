import { useEffect, useState } from 'react';
import { useCloudStatus } from '../lib/cloud-status';
import { CloudAccessSettings } from './CloudAccessSettings';
import type { CloudHostRow, PublicAppSettings, RelayAccountProvider, RemoteAccountMac, RemoteHostStatus } from '@sideboard-ai/core';
import { AssistantsSettings } from './AssistantsSettings';
import { CursorMark, EntireMark, GitHubMark } from './GitHostMarks';
import { PairingQr } from './PairingQr';
import { errorText } from '../lib/ipc-error';

const TESTFLIGHT_URL = 'https://testflight.apple.com/join/6z5pHbqc';


const hostButtonStyle = { display: 'inline-flex', alignItems: 'center', gap: 8 } as const;

export function RemoteSettings({
  settings,
  applySettings,
  busy,
  setBusy,
  setError,
}: {
  settings: PublicAppSettings;
  applySettings: (next: PublicAppSettings) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
}) {
  const [remote, setRemote] = useState<RemoteHostStatus | null>(null);
  const [labelDraft, setLabelDraft] = useState('');
  const [relayDraft, setRelayDraft] = useState(settings.integrations.remoteRelayUrl ?? '');
  const [signingIn, setSigningIn] = useState<RelayAccountProvider | 'out' | null>(null);
  const [pairing, setPairing] = useState(false);
  const [macs, setMacs] = useState<Array<RemoteAccountMac & { thisMac: boolean }>>([]);
  const [macsLoaded, setMacsLoaded] = useState(false);
  const [macsFailed, setMacsFailed] = useState(false);
  const [cloudHosts, setCloudHosts] = useState<CloudHostRow[]>([]);
  const cloud = useCloudStatus();
  const [locking, setLocking] = useState(false);
  const [forgettingId, setForgettingId] = useState<string | null>(null);
  const signedIn = Boolean(settings.integrations.hasRemoteAccount);

  useEffect(() => {
    void window.sideboard.getRemoteStatus?.().then(setRemote).catch(() => undefined);
  }, []);

  useEffect(() => {
    setLabelDraft((prev) => settings.integrations.slackDeviceLabel?.trim() || prev);
  }, [settings.integrations.slackDeviceLabel]);

  useEffect(() => {
    setRelayDraft(settings.integrations.remoteRelayUrl ?? '');
  }, [settings.integrations.remoteRelayUrl]);

  useEffect(() => {
    if (!signedIn) {
      setMacs([]);
      setMacsLoaded(false);
      setMacsFailed(false);
      setCloudHosts([]);
      return;
    }
    let cancelled = false;
    // A relay without cloud support answers 404; the Cloud section just stays hidden.
    void window.sideboard
      .listRemoteCloudHosts?.()
      .then((rows) => {
        if (!cancelled) setCloudHosts(rows);
      })
      .catch(() => {
        if (!cancelled) setCloudHosts([]);
      });
    void window.sideboard
      .listRemoteAccountMacs()
      .then((rows) => {
        if (cancelled) return;
        setMacs(rows);
        setMacsFailed(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setMacs([]);
        setMacsFailed(true);
        setError(errorText(err));
      })
      .finally(() => {
        if (!cancelled) setMacsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [signedIn, remote?.connected, remote?.deviceLabel, settings.integrations.remoteAccountEmail, setError]);

  useEffect(() => {
    const api = window.sideboard.getRemoteStatus;
    if (typeof api !== 'function') return;
    const id = window.setInterval(() => {
      void api().then(setRemote).catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(id);
  }, []);

  async function saveLabel() {
    const label = labelDraft.trim();
    if (!label) return;
    setBusy(true);
    setError(null);
    try {
      const next = await window.sideboard.updateIntegrationsSettings({
        slackDeviceLabel: label,
      });
      applySettings(next);
      setLabelDraft(next.integrations.slackDeviceLabel?.trim() || '');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveRelay() {
    setBusy(true);
    setError(null);
    try {
      const raw = relayDraft.trim();
      const next = await window.sideboard.updateIntegrationsSettings({
        remoteRelayUrl: raw || null,
      });
      applySettings(next);
      setRelayDraft(next.integrations.remoteRelayUrl ?? '');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function signIn(provider: RelayAccountProvider) {
    setSigningIn(provider);
    setError(null);
    try {
      const next = await window.sideboard.startRemoteAccountLogin(provider);
      applySettings(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSigningIn(null);
    }
  }

  async function lockCloud() {
    const ok = window.confirm(
      'Lock my cloud? Your cloud host stops every workspace, deletes its vault, and stops answering. The relay forgets it. This is final: recovery is destroy and a new deploy. Lock does not end your subscription sign-ins: also sign out at chatgpt.com and claude.ai.',
    );
    if (!ok) return;
    setLocking(true);
    try {
      await window.sideboard.lockMyCloud();
      setCloudHosts(await window.sideboard.listRemoteCloudHosts());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLocking(false);
    }
  }

  async function forgetMac(mac: RemoteAccountMac & { thisMac: boolean }) {
    const name = mac.thisMac ? 'this Mac' : mac.deviceLabel || 'that Mac';
    const extra = mac.thisMac
      ? ' This Mac will be signed out.'
      : ' A Mac that is still signed in registers again the next time it connects.';
    if (!window.confirm(`Forget ${name}? Its slot will be free.${extra}`)) return;
    setForgettingId(mac.deviceId);
    setError(null);
    try {
      const next = await window.sideboard.forgetRemoteAccountMac(mac.deviceId);
      applySettings(next);
      if (!mac.thisMac) {
        const rows = await window.sideboard.listRemoteAccountMacs();
        setMacs(rows);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setForgettingId(null);
    }
  }

  async function signOut() {
    setSigningIn('out');
    setError(null);
    try {
      const next = await window.sideboard.disconnectRemoteAccount();
      applySettings(next);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSigningIn(null);
    }
  }

  const status = remote?.phoneConnected
    ? 'Phone connected'
    : remote?.connected
      ? 'Relay connected'
      : remote?.running
        ? 'Connecting…'
        : 'Remote is off';

  return (
    <div className="settings-body">
      <p className="settings-lead">
        Name this Mac and set the phone relay. Slack uses the Mac name. Connect Slack teams
        under Collaboration.
      </p>

      <div className="settings-section settings-section-card">
        <div className="settings-section-title">This Mac</div>
        <p className="settings-hint">
          Name shown in the phone’s desktop list and on Slack replies (<code>Work: …</code>). A
          phone can pair with more than one Mac and you pick which one to open. Address this Mac
          in a Slack DM with <code>work:</code> or <code>personal:</code> at the start. Keep Sideboard
          open.
        </p>
        <div className="settings-key-row" style={{ marginTop: 12 }}>
          <input
            type="text"
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder="Work"
          />
          <button
            type="button"
            disabled={
              busy ||
              !labelDraft.trim() ||
              labelDraft.trim() === (settings.integrations.slackDeviceLabel?.trim() || '')
            }
            onClick={() => void saveLabel()}
          >
            Save name
          </button>
        </div>
      </div>

      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Relay</div>
        <p className="settings-hint">
          Leave this blank to use Sideboard’s relay for the phone. Slack sign-in and Listen stay
          on Sideboard’s Slack relay. To run your own phone relay, deploy the relay service (not
          the website) and paste the same address here and in the phone app. Push messages are
          not supported on a custom relay. Saving a different relay signs this Mac out.
        </p>
        <div className="settings-key-row" style={{ marginTop: 12 }}>
          <input
            type="text"
            value={relayDraft}
            onChange={(e) => setRelayDraft(e.target.value)}
            placeholder="wss://relay.sideboard.build/remote"
            spellCheck={false}
          />
          <button
            type="button"
            disabled={busy || relayDraft.trim() === (settings.integrations.remoteRelayUrl?.trim() || '')}
            onClick={() => void saveRelay()}
          >
            Save relay
          </button>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-group-title">Phone</div>
        <p className="settings-group-hint">
          Scan this with the iPhone camera to install from TestFlight. Sign in here, then show a
          code the phone can scan. The phone chats with the orchestrator on this Mac. Agents stay
          here. The relay only carries message text.
        </p>
        <PairingQr value={TESTFLIGHT_URL} alt="iPhone TestFlight install code" />
        <input
          readOnly
          value={TESTFLIGHT_URL}
          aria-label="TestFlight link to open on iPhone"
          onFocus={(event) => event.currentTarget.select()}
          style={{ width: '100%', marginTop: 8 }}
        />

      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Phone sign-in</div>
        <p className="settings-hint">
          {signedIn
            ? `Signed in${settings.integrations.remoteAccountEmail ? ` as ${settings.integrations.remoteAccountEmail}` : ''}. The phone uses this account to reach this Mac.`
            : 'Sign in with GitHub, Cursor, or Entire. The phone uses this account to reach this Mac. Each project keeps its own origin.'}
        </p>
        <p className="settings-status-text" style={{ marginTop: 10 }}>
          <span
            className={`settings-dot ${remote?.connected ? 'ok' : ''}`}
            style={{ display: 'inline-block', marginRight: 8 }}
          />
          {status}
          {remote?.deviceLabel ? <span className="settings-hint"> · {remote.deviceLabel}</span> : null}
        </p>
        {remote?.lastError ? <p className="settings-hint">{remote.lastError}</p> : null}
        <div className="settings-key-row" style={{ marginTop: 12 }}>
          {signedIn ? null : (
            <button
              type="button"
              disabled={busy || signingIn !== null}
              onClick={() => void signIn('github')}
              style={hostButtonStyle}
            >
              <GitHubMark />
              {signingIn === 'github' ? 'Waiting for GitHub…' : 'Sign in with GitHub'}
            </button>
          )}
          {signedIn ? null : (
            <button
              type="button"
              disabled={busy || signingIn !== null}
              onClick={() => void signIn('cursor')}
              style={hostButtonStyle}
            >
              <CursorMark />
              {signingIn === 'cursor' ? 'Waiting for Cursor…' : 'Sign in with Cursor'}
            </button>
          )}
          {signedIn ? null : (
            <button
              type="button"
              disabled={busy || signingIn !== null}
              onClick={() => void signIn('entire')}
              style={hostButtonStyle}
            >
              <EntireMark />
              {signingIn === 'entire' ? 'Waiting for Entire…' : 'Sign in with Entire'}
            </button>
          )}
          {signedIn ? (
            <button type="button" disabled={busy || signingIn !== null} onClick={() => void signOut()}>
              {signingIn === 'out' ? 'Signing out…' : 'Sign out'}
            </button>
          ) : null}
        </div>
      </div>

      {signedIn ? (
        <div className="settings-section settings-section-card">
          <div className="settings-section-title">Macs</div>
          <p className="settings-hint">
            This account can register 3 Macs. Forget a Mac you no longer use to free its slot.
            Forgetting this Mac signs it out. Sign out keeps the slot.
          </p>
          {macsLoaded && !macsFailed && macs.length === 0 ? (
            <p className="settings-hint">No Macs registered yet. This Mac registers when the relay connects.</p>
          ) : (
            <div className="settings-mac-list">
              {macs.map((mac) => (
                <div key={mac.deviceId} className="settings-mac-row">
                  <span>
                    {mac.deviceLabel || 'Mac'}
                    {mac.thisMac ? <span className="settings-hint"> · This Mac</span> : null}
                  </span>
                  <button
                    type="button"
                    disabled={busy || signingIn !== null || forgettingId !== null}
                    onClick={() => void forgetMac(mac)}
                  >
                    {forgettingId === mac.deviceId ? 'Forgetting…' : 'Forget'}
                  </button>
                </div>
              ))}
            </div>
          )}
          {cloudHosts.length > 0 ? (
            <>
              <div className="settings-section-title">Cloud</div>
              <p className="settings-hint">
                Your cloud host signs in like a Mac but does not use a Mac slot. Remove it with
                sideboard cloud destroy.
              </p>
              <div className="settings-mac-list">
                {cloudHosts.map((host) => (
                  <div key={host.deviceId} className="settings-mac-row">
                    <span>
                      {host.deviceLabel || 'Cloud'}
                      <span className="settings-hint">
                        {' · '}
                        {host.ownerBound
                          ? host.online
                            ? 'Online'
                            : 'Offline'
                          : 'Waiting for approval on the Mac that deployed it'}
                      </span>
                    </span>
                    {cloud?.deviceId === host.deviceId && host.ownerBound ? (
                      <button type="button" disabled={locking} onClick={() => void lockCloud()}>
                        {locking ? 'Locking…' : 'Lock my cloud'}
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            </>
          ) : null}
          {cloudHosts.length > 0 ? <CloudAccessSettings /> : null}
          {cloud?.lock ? (
            <div className="settings-hint" role="status">
              {cloud.lock.text.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="settings-section settings-section-card">
        <div className="settings-section-title">Pair a phone</div>
        <p className="settings-hint">
          Scan this code with the Sideboard phone app. It pins this Mac and expires in 10 minutes.
        </p>
        {remote?.pairingCode ? (
          <>
            <PairingQr value={remote.pairingCode} />
            <p className="settings-hint">Paste this line if you can’t scan.</p>
            <input
              readOnly
              value={remote.pairingCode}
              onFocus={(event) => event.currentTarget.select()}
              style={{ width: '100%' }}
            />
          </>
        ) : null}
        <button
          type="button"
          disabled={busy || pairing || !remote?.connected || !signedIn}
          onClick={() => {
            setPairing(true);
            void window.sideboard
              .requestRemotePairingCode?.()
              .then((next) => {
                if (!next) return;
                setRemote((current) => {
                  if (next.pairingCode || !current?.pairingCode) return next;
                  return { ...next, pairingCode: current.pairingCode };
                });
              })
              .finally(() => setPairing(false));
          }}
        >
          {pairing ? 'Getting code…' : 'Show pairing code'}
        </button>
      </div>

      <AssistantsSettings
        settings={settings}
        applySettings={applySettings}
        busy={busy}
        setBusy={setBusy}
        setError={setError}
      />
      </div>
    </div>
  );
}
