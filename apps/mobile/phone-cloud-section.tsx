import type React from 'react';
import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { WAITING_FOR_APPROVAL_TEXT } from '../../packages/core/src/cloud/client/approval-view';
import { cancelCloudEnroll, listPhoneCloudSecrets, lockFromPhone, phoneAssistants, phoneCloudEnrolledFor, phoneCloudOwners, phoneCloudReadError, requestCloudEnroll, revokeAssistantFromPhone, revokeFromPhone, revokeNoteFromPhone, type PhoneCloudView } from './phone-cloud';
import { PhoneCloudAsks } from './phone-cloud-asks-view';
import { phoneCloudDeployedText, phoneCloudHostEntries, phoneCloudOwner, phoneCloudPendingText, phoneCloudRunning, phoneCloudSecretLabel, phoneMacCloudStatus, type PhoneCloudHost, type PhoneCloudOwner } from './phone-cloud-mac';
import { usePhoneCloud } from './phone-cloud-offer';
import { offCloud, phoneCloudNoticeText, phoneCloudSectionRows, phoneCloudStatusText } from './phone-cloud-view';
import { styles } from './styles';

/**
 * The cloud host on "Choose a desktop" (docs/system/self-hosted-cloud.md §2.3,
 * §25.7), inside the row of the Mac that deployed it (phone-cloud-mac.ts). It
 * stands alone only when this phone cannot tell which Mac that is.
 * - before approval, information only, with no Approve (only the Mac that
 *   deployed it can approve);
 * - approved but this phone not added: "Add this phone", which the owner Mac
 *   signs the next time this phone opens it;
 * - added: the row opens the one list, with the Mac on or off
 *   (phone-one-list.ts, C9); under "Cloud" are what the cloud holds, with
 *   Revoke, and Lock my cloud, with the two results shown apart;
 * - `mcp-write` asks from cloud workspaces show under the Macs (PhoneCloudAsks, S3);
 * - a changed host key, a removal or a Lock says so (§25.7, C8).
 */

type Desktop = { deviceId: string; deviceLabel: string; online: boolean | null; expired: boolean };

export type PhoneDesktopsCloud<D> = {
  relayUrl: string;
  sessionTokens: string[];
  /** Open the one list, from the cloud's copy while `mac` does not answer. Null: no Mac to go with it. */
  onOpenList: (mac: D | null) => void;
};

export type PhoneMacCloud = {
  /** The row's status line and dot, or null to keep the Mac's own. */
  status: { text: string; on: boolean } | null;
  /** This phone is on the cloud host, so the list opens with the Mac off. */
  opensList: boolean;
  /** The "Cloud" part of the row. */
  part: React.ReactNode;
};

export function usePhoneCloudDesktops<D extends Desktop>(desktops: D[], cloud: PhoneDesktopsCloud<D>, onChoose: (mac: D) => void): { macCloud: (mac: D) => PhoneMacCloud | null; below: React.ReactNode } {
  const { relayUrl, sessionTokens } = cloud;
  const { hosts, view, looked } = usePhoneCloud(relayUrl, sessionTokens);
  const [owners, setOwners] = useState(phoneCloudOwners.all);
  useEffect(() => {
    const off = phoneCloudOwners.onChange(() => setOwners(phoneCloudOwners.all()));
    void phoneCloudOwners.hydrate().then(() => setOwners(phoneCloudOwners.all()));
    return off;
  }, []);
  const seen = { deviceId: view.deviceId, mirrorMacs: view.mirror.rows.map((r) => r.mac) };
  const entries = sessionTokens.length === 0 ? [] : phoneCloudHostEntries(phoneCloudSectionRows(hosts, view), view);
  const placed = entries.map((host) => ({ host, owner: phoneCloudOwner(host.deviceId, desktops, owners, seen) }));
  // What the mirror named is kept, so it holds after the saved list is deleted (a Lock).
  const matched = placed.find((p) => p.owner.mac && !owners[p.host.deviceId]);
  useEffect(() => {
    if (matched) void phoneCloudOwners.learn(matched.host.deviceId, matched.owner.mac!.deviceId);
  }, [matched?.host.deviceId, matched?.owner.mac?.deviceId]);

  const readError = sessionTokens.length === 0 ? null : phoneCloudReadError();
  const running = phoneCloudRunning(view.workspaces);
  const part = (host: PhoneCloudHost, owner: PhoneCloudOwner<D>) => (
    <PhoneCloudPart key={host.deviceId} host={host} owner={owner} view={view} relayUrl={relayUrl} sessionTokens={sessionTokens} onChoose={onChoose} />
  );

  return {
    macCloud(mac) {
      const mine = placed.filter((p) => p.owner.mac?.deviceId === mac.deviceId);
      // A redeployed cloud can leave two: the one this phone is on speaks for the row.
      const lead = mine.find((p) => p.host.row?.enrolled) ?? mine[0];
      if (!lead) return null;
      return {
        status: phoneMacCloudStatus(mac, lead.host, { connected: view.connected, looked, running }),
        opensList: mine.some((p) => p.host.row?.enrolled),
        part: <View style={styles.cloudPart}>{mine.map((p) => part(p.host, p.owner))}</View>,
      };
    },
    below: (
      <View>
        {sessionTokens.length > 0 ? <PhoneCloudAsks relayUrl={relayUrl} sessionTokens={sessionTokens} /> : null}
        {readError ? <Text style={styles.hint}>{readError}</Text> : null}
        {placed
          .filter((p) => !p.owner.mac)
          .map(({ host, owner }) => (
            <View key={host.deviceId} style={[styles.row, styles.rowStacked]}>
              <Pressable accessibilityRole="button" disabled={!host.row?.enrolled} onPress={() => cloud.onOpenList(null)}>
                <Text style={styles.rowTitle}>{host.label}</Text>
                <Text style={styles.hint}>{phoneCloudDeployedText(owner.name)}</Text>
                {host.row?.enrolled ? <Text style={styles.hint}>{phoneCloudStatusText(view)}</Text> : null}
                {host.row?.enrolled ? <Text style={styles.link}>Workspaces</Text> : null}
              </Pressable>
              {part(host, owner)}
            </View>
          ))}
      </View>
    ),
  };
}

/** One host's controls: what it says, adding this phone, and under "Cloud" what it holds and Lock. */
function PhoneCloudPart<D extends Desktop>({ host, owner, view, relayUrl, sessionTokens, onChoose }: { host: PhoneCloudHost; owner: PhoneCloudOwner<D>; view: PhoneCloudView; relayUrl: string; sessionTokens: string[]; onChoose: (mac: D) => void }) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [secrets, setSecrets] = useState<{ id: string; name: string; version: number }[]>([]);
  const [revokes, setRevokes] = useState<Record<string, string>>({});
  // S3b: assistants connected to the cloud host, with Revoke (a revoke-connector entry).
  const [assistants, setAssistants] = useState<{ id: string; clientName: string; redirectHost: string; revokedAt: number | null }[]>([]);
  const row = host.row;
  const enrolled = row?.enrolled ?? false;
  // Secrets and assistants are read live, once connected; only the workspace list is saved.
  useEffect(() => {
    if (!view.connected || !enrolled) return;
    let live = true;
    void listPhoneCloudSecrets(relayUrl, sessionTokens).then((list) => live && setSecrets(list), () => undefined);
    void phoneAssistants(relayUrl, sessionTokens).then((next) => live && setAssistants(next?.grants ?? []), () => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.connected, enrolled]);

  // Locked or removed, even on the relay's word, nothing read from it stays on screen.
  const onCloud = enrolled && phoneCloudEnrolledFor() !== null && !offCloud(view.notice);
  const shownSecrets = onCloud ? secrets : [];
  const shownAssistants = onCloud ? assistants : [];
  const controls = Boolean(row?.lockable) || shownSecrets.length > 0 || shownAssistants.length > 0;
  const pending = Boolean(row?.ownerBound) && view.enrollPending && (!enrolled || host.notice === 'key-changed');

  function confirmLock() {
    Alert.alert(
      'Lock my cloud?',
      'Your cloud host stops every workspace, deletes its vault and stops answering. The relay forgets it, and this phone deletes its saved list. This is final. Lock does not end your subscription sign-ins: also sign out at chatgpt.com and claude.ai.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Lock',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void lockFromPhone(relayUrl, sessionTokens)
              .then(setLines, (err: unknown) => setLines([err instanceof Error ? err.message : String(err)]))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  }

  function confirmRevoke(secret: { id: string; name: string; version: number }) {
    Alert.alert(`Revoke ${phoneCloudSecretLabel(secret)}?`, 'Revoke it at the vendor too.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Revoke',
        style: 'destructive',
        onPress: () =>
          void revokeFromPhone(relayUrl, sessionTokens, secret.id, secret.version).then((text) => {
            setRevokes((prev) => ({ ...prev, [secret.id]: text }));
            // A workspace that does not answer is stopped after half a minute: the row says so when it is known.
            void revokeNoteFromPhone(relayUrl, sessionTokens, secret.id, secret.version).then((note) => note && setRevokes((prev) => ({ ...prev, [secret.id]: `${text}. ${note}` })), () => undefined);
          }),
      },
    ]);
  }

  return (
    <View>
      {controls ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} style={styles.cloudToggle} onPress={() => setOpen((was) => !was)}>
          <Text style={styles.link}>
            {open ? '▾' : '▸'} Cloud · {host.label}
          </Text>
        </Pressable>
      ) : (
        <Text style={styles.hint}>Cloud · {host.label}</Text>
      )}
      {host.notice ? <Text style={styles.hint}>{phoneCloudNoticeText({ notice: host.notice, unproven: view.unproven })}</Text> : null}
      {row && !row.ownerBound ? <Text style={styles.hint}>{WAITING_FOR_APPROVAL_TEXT}</Text> : null}
      {pending ? (
        <Pressable accessibilityRole={owner.mac ? 'button' : 'text'} disabled={!owner.mac} onPress={() => owner.mac && onChoose(owner.mac)}>
          <Text style={owner.mac ? styles.link : styles.hint}>{phoneCloudPendingText(owner)}</Text>
        </Pressable>
      ) : row?.ownerBound && !enrolled ? (
        <Text style={styles.hint}>This phone is not on your cloud host yet.</Text>
      ) : null}
      {enrolled && !view.connected && owner.mac ? <Text style={styles.hint}>{phoneCloudStatusText(view)}</Text> : null}
      {pending ? (
        <Pressable accessibilityRole="button" style={styles.cloudToggle} onPress={cancelCloudEnroll}>
          <Text style={styles.ghostText}>Cancel adding</Text>
        </Pressable>
      ) : null}
      {row?.canAdd ? (
        <Pressable accessibilityRole="button" style={styles.cloudToggle} onPress={requestCloudEnroll}>
          <Text style={styles.link}>{host.notice ? 'Add this phone again' : 'Add this phone'}</Text>
        </Pressable>
      ) : null}
      {open ? (
        <>
          {shownSecrets.map((s) => (
            <View key={s.id} style={styles.cloudItem}>
              <View style={styles.rowMain}>
                <Text style={styles.status}>{phoneCloudSecretLabel(s)}</Text>
                <Text style={styles.hint}>{revokes[s.id] ?? 'In your cloud'}</Text>
              </View>
              {revokes[s.id] ? null : (
                <Pressable accessibilityRole="button" style={styles.ghost} onPress={() => confirmRevoke(s)}>
                  <Text style={styles.ghostText}>Revoke</Text>
                </Pressable>
              )}
            </View>
          ))}
          {shownAssistants.map((g) => (
            <View key={g.id} style={styles.cloudItem}>
              <View style={styles.rowMain}>
                <Text style={styles.status}>Assistant “{g.clientName}” (self-reported)</Text>
                <Text style={styles.hint}>{revokes[g.id] ?? (g.revokedAt ? 'Revoked' : `Returns to ${g.redirectHost}`)}</Text>
              </View>
              {revokes[g.id] || g.revokedAt ? null : (
                <Pressable
                  accessibilityRole="button"
                  style={styles.ghost}
                  onPress={() =>
                    Alert.alert(`Revoke “${g.clientName}”?`, 'It loses access to your cloud workspaces at once.', [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Revoke',
                        style: 'destructive',
                        onPress: () => void revokeAssistantFromPhone(relayUrl, sessionTokens, g.id).then((text) => setRevokes((prev) => ({ ...prev, [g.id]: text }))),
                      },
                    ])
                  }
                >
                  <Text style={styles.ghostText}>Revoke</Text>
                </Pressable>
              )}
            </View>
          ))}
          {row?.lockable ? (
            <Pressable accessibilityRole="button" style={styles.cloudToggle} disabled={busy} onPress={confirmLock}>
              <Text style={styles.ghostText}>{busy ? 'Locking…' : 'Lock my cloud'}</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {lines.map((line) => (
        <Text key={line} style={styles.hint}>
          {line}
        </Text>
      ))}
    </View>
  );
}
