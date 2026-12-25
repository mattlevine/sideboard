import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { WAITING_FOR_APPROVAL_TEXT } from '../../packages/core/src/cloud/client/approval-view';
import { cancelCloudEnroll, listPhoneCloudSecrets, lockFromPhone, phoneAssistants, phoneCloudEnrolledFor, phoneCloudReadError, requestCloudEnroll, revokeAssistantFromPhone, revokeFromPhone, type PhoneCloudRow } from './phone-cloud';
import { PhoneCloudAsks } from './phone-cloud-asks-view';
import { usePhoneCloud } from './phone-cloud-offer';
import { offCloud, offForGood, phoneCloudNoticeText, phoneCloudStatusText } from './phone-cloud-view';
import { styles } from './styles';

/**
 * The cloud host on "Choose a desktop" (docs/system/self-hosted-cloud.md §2.3):
 * - before approval, information only, with no Approve (only the Mac that
 *   deployed it can approve);
 * - approved but this phone not added: "Add this phone", which the owner Mac
 *   signs the next time this phone opens it;
 * - added: its cloud workspaces from the saved list, with the Mac on or off
 *   (marked when not connected), Lock my cloud, with the two results shown
 *   apart, and any `mcp-write` asks from cloud workspaces (PhoneCloudAsks, S3);
 * - a changed host key, a removal or a Lock says so (§25.7, C8).
 */
export function PhoneCloudSection({ relayUrl, sessionTokens }: { relayUrl: string; sessionTokens: string[] }) {
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [secrets, setSecrets] = useState<{ id: string; name: string; version: number }[]>([]);
  const [revokes, setRevokes] = useState<Record<string, string>>({});
  // S3b: assistants connected to the cloud host, with Revoke (a revoke-connector entry).
  const [assistants, setAssistants] = useState<{ id: string; clientName: string; redirectHost: string; revokedAt: number | null }[]>([]);
  const { hosts, view } = usePhoneCloud(relayUrl, sessionTokens);
  // Secrets and assistants are read live, once connected; only the workspace list is saved.
  useEffect(() => {
    if (!view.connected) return;
    let live = true;
    void listPhoneCloudSecrets(relayUrl, sessionTokens).then((list) => live && setSecrets(list), () => undefined);
    void phoneAssistants(relayUrl, sessionTokens).then((next) => live && setAssistants(next?.grants ?? []), () => undefined);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.connected]);
  if (sessionTokens.length === 0) return null;
  const readError = phoneCloudReadError();
  // The relay did not answer (or no longer lists it): the saved host is still shown, with its saved list.
  const saved = view.deviceId && !offForGood(view) && !hosts?.some((r) => r.deviceId === view.deviceId);
  const rows: PhoneCloudRow[] = [...(hosts ?? []), ...(saved ? [{ deviceId: view.deviceId!, deviceLabel: view.hostLabel, online: false, ownerBound: true }] : [])];
  if (rows.length === 0 && lines.length === 0 && !view.notice && !readError) return null;

  // Locked or removed, even on the relay's word, nothing read from it stays on screen.
  const onCloud = phoneCloudEnrolledFor() !== null && !offCloud(view.notice);

  function confirmLock() {
    Alert.alert(
      'Lock my cloud?',
      'Your cloud host stops every workspace, deletes its vault and stops answering. The relay forgets it, and this phone deletes its saved list. This is final.',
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

  return (
    <View>
      <PhoneCloudAsks relayUrl={relayUrl} sessionTokens={sessionTokens} />
      {readError ? <Text style={styles.hint}>{readError}</Text> : null}
      {view.notice ? <Text style={styles.hint}>{phoneCloudNoticeText({ notice: view.notice, unproven: view.unproven })}</Text> : null}
      {rows.map((row) => {
        const enrolled = phoneCloudEnrolledFor() === row.deviceId;
        // After a changed key the phone is added again, the same way it was the first time.
        const canAdd = row.ownerBound && (!enrolled || view.notice === 'key-changed') && !view.enrollPending;
        return (
          <View key={row.deviceId}>
            <View style={styles.row}>
              <View style={styles.rowMain}>
                <Text style={styles.rowTitle}>{row.deviceLabel || 'Cloud'}</Text>
                <Text style={styles.hint}>
                  {!row.ownerBound
                    ? WAITING_FOR_APPROVAL_TEXT
                    : view.enrollPending
                      ? 'Open the Mac that deployed it to finish adding this phone.'
                      : enrolled
                        ? phoneCloudStatusText(view)
                        : 'This phone is not on your cloud host yet.'}
                </Text>
              </View>
              {row.ownerBound && enrolled ? (
                <Pressable accessibilityRole="button" disabled={busy} onPress={confirmLock}>
                  <Text style={styles.hint}>{busy ? 'Locking…' : 'Lock my cloud'}</Text>
                </Pressable>
              ) : null}
              {row.ownerBound && view.enrollPending ? (
                <Pressable accessibilityRole="button" onPress={cancelCloudEnroll}>
                  <Text style={styles.hint}>Cancel adding</Text>
                </Pressable>
              ) : null}
              {canAdd ? (
                <Pressable accessibilityRole="button" onPress={requestCloudEnroll}>
                  <Text style={styles.hint}>{view.notice ? 'Add this phone again' : 'Add this phone'}</Text>
                </Pressable>
              ) : null}
            </View>
            {enrolled
              ? view.workspaces.map((w) => (
                  <View key={w.id} style={styles.row}>
                    <View style={styles.rowMain}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {w.title}
                      </Text>
                      <Text style={styles.hint}>{view.connected ? w.meta : `${w.meta} (saved)`}</Text>
                    </View>
                  </View>
                ))
              : null}
          </View>
        );
      })}
      {(onCloud ? secrets : []).map((s) => (
        <View key={s.id} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{s.name}</Text>
            <Text style={styles.hint}>{revokes[s.id] ?? 'In your cloud'}</Text>
          </View>
          {revokes[s.id] ? null : (
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                Alert.alert(`Revoke ${s.name}?`, 'Revoke it at the vendor too.', [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Revoke',
                    style: 'destructive',
                    onPress: () => void revokeFromPhone(relayUrl, sessionTokens, s.id, s.version).then((text) => setRevokes((prev) => ({ ...prev, [s.id]: text }))),
                  },
                ])
              }
            >
              <Text style={styles.hint}>Revoke</Text>
            </Pressable>
          )}
        </View>
      ))}
      {(onCloud ? assistants : []).map((g) => (
        <View key={g.id} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>Assistant “{g.clientName}” (self-reported)</Text>
            <Text style={styles.hint}>{revokes[g.id] ?? (g.revokedAt ? 'Revoked' : `Returns to ${g.redirectHost}`)}</Text>
          </View>
          {revokes[g.id] || g.revokedAt ? null : (
            <Pressable
              accessibilityRole="button"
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
              <Text style={styles.hint}>Revoke</Text>
            </Pressable>
          )}
        </View>
      ))}
      {lines.map((line) => (
        <Text key={line} style={styles.hint}>
          {line}
        </Text>
      ))}
    </View>
  );
}
