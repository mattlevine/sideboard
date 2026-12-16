import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { WAITING_FOR_APPROVAL_TEXT } from '../../packages/core/src/cloud/client/approval-view';
import { hydratePhoneCloud, listPhoneCloud, lockFromPhone, openPhoneCloud, phoneAssistants, phoneCloudEnrolledFor, phoneCloudReadError, requestCloudEnroll, revokeAssistantFromPhone, revokeFromPhone, type PhoneCloudRow } from './phone-cloud';
import { PhoneCloudAsks } from './phone-cloud-asks-view';
import { styles } from './styles';

/**
 * The cloud host on "Choose a desktop" (docs/system/self-hosted-cloud.md §2.3):
 * - before approval, information only, with no Approve (only the Mac that
 *   deployed it can approve);
 * - approved but this phone not added: "Add this phone", which the owner Mac
 *   signs the next time this phone opens it;
 * - added: Lock my cloud, with the two results shown apart, and any
 *   `mcp-write` asks from cloud workspaces (PhoneCloudAsks, S3).
 */
export function PhoneCloudSection({ relayUrl, sessionTokens }: { relayUrl: string; sessionTokens: string[] }) {
  const [rows, setRows] = useState<PhoneCloudRow[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(false);
  const [secrets, setSecrets] = useState<{ id: string; name: string; version: number }[]>([]);
  const [revokes, setRevokes] = useState<Record<string, string>>({});
  // S3b: assistants connected to the cloud host, with Revoke (a revoke-connector entry).
  const [assistants, setAssistants] = useState<{ id: string; clientName: string; redirectHost: string; revokedAt: number | null }[]>([]);
  const tokens = sessionTokens.join(',');
  useEffect(() => {
    let live = true;
    void hydratePhoneCloud()
      .then(() => {
        const error = phoneCloudReadError();
        if (error && live) setLines([error]);
        return listPhoneCloud(relayUrl, sessionTokens);
      })
      .then((next) => {
        if (!live) return;
        setRows(next);
        // An added phone keeps a session here, so it attests a restarted host and can revoke.
        if (next.some((r) => r.ownerBound && r.deviceId === phoneCloudEnrolledFor())) {
          void openPhoneCloud(relayUrl, sessionTokens).then((list) => live && setSecrets(list), () => undefined);
          void phoneAssistants(relayUrl, sessionTokens).then((view) => live && setAssistants(view?.grants ?? []), () => undefined);
        }
      });
    // The session stays open for the mcp-write asks feed (phone-cloud-asks-view.tsx), which closes it in the background.
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayUrl, tokens]);
  if (rows.length === 0 && lines.length === 0) return null;

  function confirmLock() {
    Alert.alert(
      'Lock my cloud?',
      'Your cloud host stops every workspace, deletes its vault and stops answering. The relay forgets it. This is final.',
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
      {rows.map((row) => {
        const enrolled = phoneCloudEnrolledFor() === row.deviceId;
        return (
          <View key={row.deviceId} style={styles.row}>
            <View style={styles.rowMain}>
              <Text style={styles.rowTitle}>{row.deviceLabel || 'Cloud'}</Text>
              <Text style={styles.hint}>
                {!row.ownerBound
                  ? WAITING_FOR_APPROVAL_TEXT
                  : enrolled
                    ? row.online
                      ? 'Online'
                      : 'Offline'
                    : asked
                      ? 'Open the Mac that deployed it to finish adding this phone.'
                      : 'This phone is not on your cloud host yet.'}
              </Text>
            </View>
            {row.ownerBound && enrolled ? (
              <Pressable accessibilityRole="button" disabled={busy} onPress={confirmLock}>
                <Text style={styles.hint}>{busy ? 'Locking…' : 'Lock my cloud'}</Text>
              </Pressable>
            ) : null}
            {row.ownerBound && !enrolled && !asked ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  requestCloudEnroll();
                  setAsked(true);
                }}
              >
                <Text style={styles.hint}>Add this phone</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {secrets.map((s) => (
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
      {assistants.map((g) => (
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
