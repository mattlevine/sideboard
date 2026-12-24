import { StyleSheet, Text, View } from 'react-native';
import { proofAge, type PhoneProofCheck } from './phone-proof-types';
import { palette } from './styles';

const TONE_COLOR: Record<PhoneProofCheck['tone'], string> = {
  pending: palette.muted,
  ok: palette.ok,
  warn: palette.blocked,
  err: palette.err,
};

/** The chat's completion verdict: the desktop card from the Proof tab, in the same words. */
export function PhoneProofVerdict({ check }: { check: PhoneProofCheck }) {
  const age = proofAge(Date.parse(check.at) || 0);
  // A non-breaking hyphen: a long title wraps before "Done-when", not inside it.
  const title = check.title.replace('Done-when', 'Done\u2011when');
  return (
    <View style={styles.card} accessibilityLabel="Completion check">
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: TONE_COLOR[check.tone] }]} />
        <Text style={styles.title} accessibilityRole="header">
          {title}
        </Text>
        {age ? <Text style={styles.age}>{age}</Text> : null}
      </View>
      {check.note ? <Text style={styles.body}>{check.note}</Text> : null}
      {check.misses.map((miss, i) => (
        <View key={i} style={styles.miss}>
          <Text style={styles.bullet}>•</Text>
          <Text style={styles.missText} selectable>
            {miss}
          </Text>
        </View>
      ))}
      {check.unchecked?.length ? (
        <>
          <Text style={styles.body}>Not checked: the diff and captures cannot show these.</Text>
          {check.unchecked.map((item, i) => (
            <View key={i} style={styles.miss}>
              <Text style={styles.bullet}>•</Text>
              <Text style={styles.missText} selectable>
                {item}
              </Text>
            </View>
          ))}
        </>
      ) : null}
      {check.meta ? <Text style={styles.meta}>{check.meta}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 16,
    marginTop: 4,
    marginBottom: 4,
    padding: 12,
    gap: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.elevated,
  },
  // Dot and age stay with the first line when the title wraps.
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 6 },
  title: { flex: 1, color: palette.text, fontSize: 15, lineHeight: 20, fontWeight: '600' },
  age: { color: palette.muted, fontSize: 12, lineHeight: 20 },
  body: { color: palette.secondary, fontSize: 13, lineHeight: 19 },
  miss: { flexDirection: 'row', gap: 8, paddingLeft: 2 },
  bullet: { color: palette.muted, fontSize: 13, lineHeight: 19 },
  missText: { flex: 1, color: palette.text, fontSize: 13, lineHeight: 19 },
  meta: { color: palette.muted, fontSize: 12 },
});
