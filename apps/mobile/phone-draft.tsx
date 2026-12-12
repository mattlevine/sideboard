import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ToolImage } from './markdown';
import { draftDetail, draftShownImages, draftUnseenNote, type PhoneListDraft } from './phone-display';
import { palette, styles } from './styles';

/**
 * A Post or Image draft on a Needs you row: the exact text (the post, or the
 * image caption), its images, and the kind's two buttons. A tap sends the
 * button label as the ask_user answer; the Mac records it on the draft in
 * this chat's checkout, so the skill script posts, uploads, or skips.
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
  const shown = draftShownImages(draft);
  const unseen = draftUnseenNote(draft);
  return (
    <>
      <View style={draftStyle.quote}>
        <Text style={draftStyle.text} selectable>
          {text}
        </Text>
      </View>
      {shown.length && onImage ? (
        <View style={draftStyle.images}>
          {shown.map((path) => (
            <ToolImage key={path} chatId={chatId} path={path} autoLoad small onRequest={(src) => onImage(chatId, src)} />
          ))}
        </View>
      ) : null}
      {unseen ? <Text style={styles.optionDesc}>{unseen}</Text> : null}
      <Text style={styles.optionDesc}>{draftDetail(draft)}</Text>
      <View style={draftStyle.decisions}>
        <Pressable
          style={({ pressed }) => [draftStyle.decision, draftStyle.approve, pressed && !busy ? draftStyle.pressed : null]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={draft.approve}
          onPress={() => onAnswer(draft.approve)}
        >
          <Text style={[styles.optionLabel, draftStyle.approveLabel]}>{draft.approve}</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [draftStyle.decision, pressed && !busy ? draftStyle.pressedPlain : null]}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={draft.decline}
          onPress={() => onAnswer(draft.decline)}
        >
          <Text style={[styles.optionLabel, draftStyle.declineLabel]}>{draft.decline}</Text>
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
  decisions: { flexDirection: 'row', gap: 8 },
  decision: {
    flex: 1,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.bg,
    paddingHorizontal: 12,
  },
  approve: { borderColor: palette.accent, backgroundColor: palette.accentDim },
  approveLabel: { fontWeight: '600' },
  declineLabel: { color: palette.secondary },
  pressed: { opacity: 0.8 },
  pressedPlain: { backgroundColor: palette.hover },
});
