import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { InlineMarkdownText, inlineMarkdownPlain } from './inline-markdown-text';
import { MarkdownText } from './markdown';
import {
  askAnswerText,
  askReady,
  askSendsOnPick,
  emptyAskDrafts,
  pickAskOption,
  setAskOther,
  type AskDraft,
  type AskQuestionLike,
} from './phone-ask-answers';
import { palette, styles } from './styles';

/**
 * An agent's ask on the phone, answered like the desktop card: each question
 * keeps its own pick (or its own "Other…" words), and the ask goes out once,
 * every question answered, as one message tied question by question
 * (`askAnswerText`). One one-choice question still answers on a tap.
 *
 * `card` is the open chat (numbered options, 0 is Other, as on the desktop);
 * `row` is a Needs you row, drawn with that row's own styles.
 */
export function PhoneAskForm({
  questions,
  variant,
  chatId,
  onChatLink,
  busy = false,
  rowStyle,
  headerStyle,
  blockStyle,
  onSubmit,
}: {
  questions: AskQuestionLike[];
  variant: 'card' | 'row';
  chatId: string;
  onChatLink?: (id: string) => void;
  busy?: boolean;
  rowStyle?: StyleProp<ViewStyle>;
  headerStyle?: StyleProp<TextStyle>;
  blockStyle?: StyleProp<ViewStyle>;
  onSubmit: (text: string) => void;
}) {
  const signature = questions.map((q) => q.question).join('\n');
  const [drafts, setDrafts] = useState<AskDraft[]>(() => emptyAskDrafts(questions));
  const [otherOpen, setOtherOpen] = useState<boolean[]>([]);
  useEffect(() => {
    setDrafts(emptyAskDrafts(questions));
    setOtherOpen([]);
  }, [signature]); // eslint-disable-line react-hooks/exhaustive-deps

  const card = variant === 'card';
  const onTap = askSendsOnPick(questions);
  const ready = askReady(questions, drafts);
  const send = (next: AskDraft[]) => {
    if (busy || !askReady(questions, next)) return;
    onSubmit(askAnswerText(questions, next));
  };
  const pick = (index: number, label: string) => {
    const next = pickAskOption(questions, drafts, index, label);
    if (onTap) send(next);
    else setDrafts(next);
  };

  return (
    <>
      {questions.map((question, qi) => {
        const draft = drafts[qi] ?? { selected: [], other: '' };
        const open = otherOpen[qi] === true;
        return (
          <View key={question.question} style={card ? styles.ask : blockStyle}>
            {question.header ? <InlineMarkdownText style={headerStyle} text={question.header} /> : null}
            <MarkdownText text={question.question} tone="ask" chatId={chatId} onChatLink={onChatLink} />
            {question.options.map((option, index) => {
              const selected = draft.selected.includes(option.label);
              return (
                <Pressable
                  key={option.label}
                  style={({ pressed }) => [
                    card ? styles.option : rowStyle,
                    pressed && !busy ? styles.pressedRow : null,
                    selected ? (card ? form.picked : [form.picked, form.pickedRow]) : null,
                  ]}
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={inlineMarkdownPlain(option.label)}
                  accessibilityHint={inlineMarkdownPlain(option.description)}
                  onPress={() => pick(qi, option.label)}
                >
                  {card ? (
                    <View style={[styles.optionNum, selected ? form.pickedNum : null]}>
                      <Text style={[styles.optionNumText, selected ? form.pickedNumText : null]}>{index + 1}</Text>
                    </View>
                  ) : null}
                  <View style={card ? styles.optionBody : null}>
                    <InlineMarkdownText style={styles.optionLabel} text={option.label} />
                    {option.description ? (
                      <InlineMarkdownText
                        style={styles.optionDesc}
                        numberOfLines={card ? undefined : 2}
                        text={option.description}
                      />
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
            <Pressable
              style={({ pressed }) => [
                card ? styles.option : rowStyle,
                pressed && !busy ? styles.pressedRow : null,
                open ? (card ? form.picked : [form.picked, form.pickedRow]) : null,
              ]}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Other answer"
              accessibilityState={{ expanded: open }}
              onPress={() => setOtherOpen((prev) => questions.map((_, i) => (i === qi ? !open : prev[i] === true)))}
            >
              {card ? (
                <View style={[styles.optionNum, open ? form.pickedNum : null]}>
                  <Text style={[styles.optionNumText, open ? form.pickedNumText : null]}>0</Text>
                </View>
              ) : null}
              <Text style={styles.optionLabel}>Other…</Text>
            </Pressable>
            {open ? (
              <View style={form.otherRow}>
                <TextInput
                  value={draft.other}
                  editable={!busy}
                  onChangeText={(text) => setDrafts(setAskOther(questions, drafts, qi, text))}
                  placeholder="Type your answer…"
                  placeholderTextColor={palette.muted}
                  multiline
                  autoFocus
                  style={[styles.input, form.otherInput]}
                  accessibilityLabel={`Your answer to ${inlineMarkdownPlain(question.question)}`}
                />
                {onTap ? (
                  <SendButton label="Send" disabled={busy || !draft.other.trim()} onPress={() => send(drafts)} />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
      {onTap ? null : (
        <SendButton label="Send answers" disabled={busy || !ready} onPress={() => send(drafts)} />
      )}
    </>
  );
}

function SendButton({ label, disabled, onPress }: { label: string; disabled: boolean; onPress: () => void }) {
  return (
    <Pressable
      style={[styles.decision, styles.decisionAllow, form.send, disabled ? styles.sendDisabled : null]}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      onPress={onPress}
    >
      <Text style={[styles.optionLabel, styles.decisionAllowLabel]}>{label}</Text>
    </Pressable>
  );
}

/** A pick, as on the desktop card: a quiet fill and an accent number, not a button's color. */
const form = StyleSheet.create({
  picked: { backgroundColor: palette.hover },
  pickedRow: { borderColor: palette.accent },
  pickedNum: { borderColor: palette.accent },
  pickedNumText: { color: palette.text },
  otherRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  otherInput: { flex: 1, minHeight: 44, maxHeight: 120, textAlignVertical: 'top' },
  send: { flex: 0, paddingHorizontal: 16 },
});
