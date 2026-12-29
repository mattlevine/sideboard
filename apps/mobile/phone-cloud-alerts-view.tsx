import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { PhoneAlertAction, PhoneCloudAlert } from './phone-cloud-alerts';
import { styles } from './styles';

type Result = { ok: boolean; message: string };

/** The cloud host's alerts in Needs you (phone-cloud-alerts.ts): read one, act on it, or Dismiss it. */
export function PhoneCloudAlerts({ alerts, onDismiss }: { alerts: PhoneCloudAlert[]; onDismiss: (id: string) => void }) {
  /** The button running on each card: one at a time, so two answers cannot cross. */
  const [busy, setBusy] = useState<Record<string, string>>({});
  /** What each button last said. */
  const [results, setResults] = useState<Record<string, Result>>({});

  const run = (card: string, key: string, action: PhoneAlertAction) => {
    setBusy((prev) => ({ ...prev, [card]: key }));
    void action
      .run()
      .catch((err: unknown): Result => ({ ok: false, message: err instanceof Error ? err.message : String(err) }))
      .then((result) => setResults((prev) => ({ ...prev, [key]: result })))
      .finally(() => setBusy(({ [card]: _done, ...rest }) => rest));
  };

  const said = (key: string) => {
    const result = results[key];
    return result?.message ? <Text style={result.ok ? styles.hint : styles.error}>{result.message}</Text> : null;
  };

  /** A card's or an item's buttons, then what each said. */
  const buttons = (card: string, scope: string, actions: PhoneAlertAction[] | undefined) =>
    actions?.length ? (
      <>
        <View style={styles.rowLine}>
          {actions.map((action) => (
            <Pressable key={action.id} accessibilityRole="button" style={styles.cloudToggle} disabled={Boolean(busy[card])} hitSlop={8} onPress={() => run(card, `${scope}/${action.id}`, action)}>
              <Text style={styles.link}>{busy[card] === `${scope}/${action.id}` ? 'Sending…' : action.label}</Text>
            </Pressable>
          ))}
        </View>
        {actions.map((action) => (
          <View key={action.id}>{said(`${scope}/${action.id}`)}</View>
        ))}
      </>
    ) : null;

  return (
    <>
      {alerts.map(({ id, title, text, items, actions, dismiss }) => {
        const dismissKey = `${id}/dismiss`;
        return (
          <View key={id} style={styles.row}>
            <View style={styles.rowMain}>
              <Text style={styles.rowTitle}>{title}</Text>
              <Text style={styles.hint}>{text}</Text>
              {items?.map((item) => (
                <View key={item.id} style={styles.cloudItem}>
                  <View style={styles.rowMain}>
                    <Text style={styles.status}>{item.text}</Text>
                    {buttons(id, `${id}/item/${item.id}`, item.actions)}
                  </View>
                </View>
              ))}
              {buttons(id, `${id}/card`, actions)}
              {said(dismissKey)}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${dismiss?.label ?? 'Dismiss'}: ${title}`}
              style={styles.ghost}
              hitSlop={8}
              disabled={Boolean(busy[id])}
              onPress={() => (dismiss ? run(id, dismissKey, dismiss) : onDismiss(id))}
            >
              <Text style={styles.ghostText}>{busy[id] === dismissKey ? 'Sending…' : (dismiss?.label ?? 'Dismiss')}</Text>
            </Pressable>
          </View>
        );
      })}
    </>
  );
}
