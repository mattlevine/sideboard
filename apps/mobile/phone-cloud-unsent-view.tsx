import { useState } from 'react';
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { UNSENT_TEXT, type CloudUnsentItem } from '../../packages/core/src/cloud/client/unsent';
import { dismissCloudUnsentMessage, sendToCloudChat } from './phone-cloud';
import { ANSWER_WAITING } from './phone-cloud-asks';
import { phonePanelHeights } from './phone-cloud-lines';
import { styles } from './styles';

/**
 * A new chat's first message that was never delivered
 * (docs/system/self-hosted-cloud.md §25.7, C11), in Needs you and in its chat
 * (`inChat`): sent again, or dismissed on every device.
 */
export function PhoneCloudUnsent({ item, relayUrl, sessionTokens, onDone, onOpen, inChat }: { item: CloudUnsentItem; relayUrl: string; sessionTokens: string[]; onDone: () => void; onOpen?: (chatId: string) => void; inChat?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [note, setNote] = useState('');
  const { message } = phonePanelHeights(useWindowDimensions().height);
  const act = (what: () => Promise<string>) => {
    setBusy(true);
    setNote('');
    void what()
      .then(setNote)
      .catch((err: unknown) => setNote(err instanceof Error ? err.message : 'Something went wrong.'))
      .finally(() => {
        setBusy(false);
        onDone();
      });
  };
  const again = () =>
    act(async () => {
      const result = await sendToCloudChat(relayUrl, sessionTokens, { kind: 'cloud', workspaceId: item.workspaceId, chatId: item.chatId, title: item.title }, item.text);
      if (result.view === 'refused') return `Not sent: ${result.reason ?? 'refused'}.`;
      // Gone once the host hears the chat has it: no second tap meanwhile.
      setSent(true);
      return result.view === 'sent' ? 'Sent.' : '';
    });
  const off = busy || sent || item.waiting;
  return (
    <View>
      {inChat ? null : (
        <Pressable accessibilityRole="button" disabled={!onOpen} onPress={() => onOpen?.(item.chatId)}>
          <Text style={styles.rowTitle} numberOfLines={1}>
            {item.title || 'Chat'}
          </Text>
          <Text style={styles.hint}>Your cloud · {item.place}</Text>
        </Pressable>
      )}
      {inChat ? (
        // A message can be very long: it scrolls by itself, with the buttons still under it.
        <ScrollView style={{ maxHeight: message, flexGrow: 0 }} nestedScrollEnabled>
          <Text style={styles.optionDesc}>{item.text}</Text>
        </ScrollView>
      ) : (
        <Text style={styles.optionDesc} numberOfLines={3}>
          {item.text}
        </Text>
      )}
      <Text style={styles.error}>{UNSENT_TEXT}</Text>
      {item.waiting ? <Text style={styles.hint}>{ANSWER_WAITING}</Text> : null}
      {note && !item.waiting ? <Text style={styles.hint}>{note}</Text> : null}
      <Pressable accessibilityRole="button" style={styles.option} disabled={off} onPress={again}>
        <Text style={styles.optionLabel}>{busy ? 'Sending…' : 'Send again'}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" style={styles.option} disabled={off} onPress={() => act(async () => (await dismissCloudUnsentMessage(relayUrl, sessionTokens, item.workspaceId), ''))}>
        <Text style={styles.optionLabel}>Dismiss</Text>
      </Pressable>
    </View>
  );
}
