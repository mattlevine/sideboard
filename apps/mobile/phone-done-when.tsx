import { Pressable, StyleSheet, Text, View } from 'react-native';
import { palette, styles } from './styles';

export type PhoneDoneWhenChoice = 'send-back' | 'accept';

/** Mirrors `doneWhen` on PhoneChatSummary: an unmet verdict left to the person. */
export type PhoneListDoneWhen = { at: string; misses: string[] };

/**
 * A Done-when row's misses and its two answers, as on the desktop card: send
 * them back to the worker, or accept the pull request as is (no agent turn).
 */
export function PhoneDoneWhen({
  doneWhen,
  busy = false,
  onAnswer,
}: {
  doneWhen: PhoneListDoneWhen;
  busy?: boolean;
  onAnswer: (choice: PhoneDoneWhenChoice) => void;
}) {
  return (
    <>
      {doneWhen.misses.map((miss, i) => (
        <View key={i} style={list.miss}>
          <Text style={list.bullet}>•</Text>
          <Text style={list.text}>{miss}</Text>
        </View>
      ))}
      <View style={styles.decisionRow}>
        <Pressable
          style={styles.decision}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Accept as is"
          onPress={() => onAnswer('accept')}
        >
          <Text style={styles.optionLabel}>Accept as is</Text>
        </Pressable>
        <Pressable
          style={[styles.decision, styles.decisionAllow]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel="Send back to fix"
          onPress={() => onAnswer('send-back')}
        >
          <Text style={[styles.optionLabel, styles.decisionAllowLabel]}>Send back to fix</Text>
        </Pressable>
      </View>
    </>
  );
}

const list = StyleSheet.create({
  miss: { flexDirection: 'row', gap: 8, paddingLeft: 2 },
  bullet: { color: palette.muted, fontSize: 13, lineHeight: 19 },
  text: { flex: 1, color: palette.text, fontSize: 13, lineHeight: 19 },
});
