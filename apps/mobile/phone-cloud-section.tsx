import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { WAITING_FOR_APPROVAL_TEXT } from '../../packages/core/src/cloud/client/approval-view';
import { hydratePhoneCloud, listPhoneCloud, lockFromPhone, phoneCloudEnrolledFor, requestCloudEnroll, type PhoneCloudRow } from './phone-cloud';
import { styles } from './styles';

/**
 * The cloud host on "Choose a desktop" (docs/system/self-hosted-cloud.md §2.3):
 * - before approval, information only, with no Approve (only the Mac that
 *   deployed it can approve);
 * - approved but this phone not added: "Add this phone", which the owner Mac
 *   signs the next time this phone opens it;
 * - added: Lock my cloud, with the two results shown apart.
 */
export function PhoneCloudSection({ relayUrl, sessionTokens }: { relayUrl: string; sessionTokens: string[] }) {
  const [rows, setRows] = useState<PhoneCloudRow[]>([]);
  const [lines, setLines] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(false);
  const tokens = sessionTokens.join(',');
  useEffect(() => {
    let live = true;
    void hydratePhoneCloud().then(() => listPhoneCloud(relayUrl, sessionTokens)).then((next) => live && setRows(next));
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
      {lines.map((line) => (
        <Text key={line} style={styles.hint}>
          {line}
        </Text>
      ))}
    </View>
  );
}
