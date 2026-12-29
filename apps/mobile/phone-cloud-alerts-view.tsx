import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { PhoneCloudAlert } from './phone-cloud-alerts';
import { styles } from './styles';

/** The cloud host's alerts in Needs you (phone-cloud-alerts.ts): read it, then Dismiss. */
export function PhoneCloudAlerts({ alerts, onDismiss }: { alerts: PhoneCloudAlert[]; onDismiss: (id: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const run = (id: string, action: NonNullable<PhoneCloudAlert['action']>) => {
    setBusy(id);
    void action
      .run()
      .then(
        (result) => result.ok || setNotes((prev) => ({ ...prev, [id]: result.message })),
        (err: unknown) => setNotes((prev) => ({ ...prev, [id]: err instanceof Error ? err.message : String(err) })),
      )
      .finally(() => setBusy(null));
  };
  return (
    <>
      {alerts.map(({ id, title, text, action }) => (
        <View key={id} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{title}</Text>
            <Text style={styles.hint}>{text}</Text>
            {notes[id] ? <Text style={styles.error}>{notes[id]}</Text> : null}
            {action ? (
              <Pressable accessibilityRole="button" style={styles.cloudToggle} disabled={busy === id} onPress={() => run(id, action)}>
                <Text style={styles.link}>{action.label}</Text>
              </Pressable>
            ) : null}
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel={`Dismiss: ${title}`} style={styles.ghost} hitSlop={8} onPress={() => onDismiss(id)}>
            <Text style={styles.ghostText}>Dismiss</Text>
          </Pressable>
        </View>
      ))}
    </>
  );
}
