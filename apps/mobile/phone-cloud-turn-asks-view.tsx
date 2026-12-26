import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { CloudTurnAsk } from '../../packages/core/src/cloud/client/turn-asks';
import type { TurnAnswer } from '../../packages/core/src/cloud/turn-ask';
import { CloudAskCard } from './phone-cloud-ask-card';
import { ANSWER_WAITING, type PhoneAskFeed } from './phone-cloud-asks';
import { phoneCloudAsk } from './phone-cloud-chat';
import { styles } from './styles';

/**
 * What cloud turns ask, in Needs you (docs/system/self-hosted-cloud.md §25.7,
 * C12): each with its chat's name, answered here or in the chat. One another
 * device answered says so, with nothing left to tap.
 */
export function PhoneCloudTurnAsks({ feed, onOpen }: { feed: PhoneAskFeed | null; onOpen?: (chatId: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const answer = (item: CloudTurnAsk, value: string | TurnAnswer) => {
    if (!feed || busy) return;
    const id = item.ask.askId;
    setBusy(id);
    setNotes((prev) => ({ ...prev, [id]: '' }));
    void feed
      .answerTurn(item, value)
      .then((result) => {
        if (!result.ok) setNotes((prev) => ({ ...prev, [id]: result.message }));
      })
      .finally(() => setBusy(null));
  };
  return (
    <>
      {(feed?.turns() ?? []).map((item) => (
        <View key={`${item.workspaceId}:${item.ask.askId}`} style={styles.row}>
          <View style={styles.rowMain}>
            <Pressable accessibilityRole="button" disabled={!onOpen} onPress={() => onOpen?.(item.chatId)}>
              <Text style={styles.rowTitle} numberOfLines={1}>
                {item.chat}
              </Text>
              <Text style={styles.hint}>Your cloud · {item.place}</Text>
            </Pressable>
            {item.answered ? (
              <>
                <Text style={styles.optionDesc}>{item.ask.header}</Text>
                <Text style={styles.hint}>{item.answered}</Text>
              </>
            ) : (
              <CloudAskCard ask={phoneCloudAsk(item.ask)} busy={item.waiting || busy === item.ask.askId} away onAnswer={(value) => answer(item, value)} />
            )}
            {item.waiting && !item.answered ? <Text style={styles.hint}>{ANSWER_WAITING}</Text> : null}
            {notes[item.ask.askId] && !item.waiting && !item.answered ? <Text style={styles.error}>{notes[item.ask.askId]}</Text> : null}
          </View>
        </View>
      ))}
    </>
  );
}
