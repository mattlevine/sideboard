import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ToolImage } from './markdown';
import { draftDetail, draftUnseenNote, type PhoneListDraft } from './phone-display';
import { palette, styles } from './styles';

/**
 * A Post, Image, or Comment draft on a Needs you row: the exact text (the
 * post, the image caption, or the comment), its images, and the kind's two
 * buttons. A tap sends the button label as the ask_user answer; the Mac
 * records it on the draft in this chat's checkout, so the skill script or
 * comment tool posts, uploads, or skips.
 */
export function DraftAnswer({
  chatId,
  text,
  draft,
  busy,
  onAnswer,
  onImage,
}: {
  chatId: string;
  text: string;
  draft: PhoneListDraft;
  busy: boolean;
  onAnswer: (text: string) => void;
  /** Fetches a worktree image over E2E `media`. */
  onImage?: (chatId: string, path: string) => void;
}) {
  const unseen = draftUnseenNote(draft);
  return (
    <>
      <View style={draftStyle.quote}>
        <Text style={draftStyle.text} selectable>
          {text}
        </Text>
      </View>
      {draft.images.length && onImage ? (
        <View style={draftStyle.images}>
          {draft.images.map((path) => (
            <ToolImage key={path} chatId={chatId} path={path} autoLoad small onRequest={(src) => onImage(chatId, src)} />
          ))}
        </View>
      ) : null}
      {unseen ? <Text style={styles.optionDesc}>{unseen}</Text> : null}
      <Text style={styles.optionDesc}>{draftDetail(draft)}</Text>
      <View style={styles.decisionRow}>
        <Pressable
          style={({ pressed }) => [styles.decision, styles.decisionAllow, pressed && !busy ? draftStyle.pressed : null]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={draft.approve}
          onPress={() => onAnswer(draft.approve)}
        >
          <Text style={[styles.optionLabel, styles.decisionAllowLabel]}>{draft.approve}</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.decision, pressed && !busy ? styles.pressedRow : null]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={draft.decline}
          onPress={() => onAnswer(draft.decline)}
        >
          <Text style={[styles.optionLabel, styles.decisionDenyText]}>{draft.decline}</Text>
        </Pressable>
      </View>
    </>
  );
}

const draftStyle = StyleSheet.create({
  quote: {
    borderLeftWidth: 3,
    borderLeftColor: palette.border,
    backgroundColor: palette.bg,
    borderRadius: 4,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  text: { color: palette.text, fontSize: 15, lineHeight: 21 },
  images: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pressed: { opacity: 0.8 },
});
