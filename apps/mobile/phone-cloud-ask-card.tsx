import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { TurnAnswer, TurnAskQuestion } from '../../packages/core/src/cloud/turn-ask';
import { withoutMirrorPlaceholders } from '../../packages/core/src/cloud/mirror-wire';
import { MarkdownText } from './markdown';
import type { PhoneCloudAsk } from './phone-cloud-chat';
import { palette, styles } from './styles';

/** What a chat waits on the person for, on the phone (docs/system/self-hosted-cloud.md §26.1, F2). */

/** Questions: one single-choice question is answered by a tap; anything else by Send answer. */
export function QuestionPicker({ questions, busy, onAnswer }: { questions: TurnAskQuestion[]; busy: boolean; onAnswer: (picked: string[][]) => void }) {
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const oneTap = questions.length === 1 && !questions[0]!.multiSelect;
  const pick = (i: number, label: string, multi: boolean) => {
    if (oneTap) return onAnswer([[label]]);
    setPicked((now) => {
      const had = now[i] ?? [];
      return { ...now, [i]: had.includes(label) ? had.filter((l) => l !== label) : multi ? [...had, label] : [label] };
    });
  };
  return (
    <>
      {questions.map((q, i) => (
        <View key={i}>
          <Text style={styles.askText}>{withoutMirrorPlaceholders(q.question)}</Text>
          {q.options.map((o) => (
            <Pressable key={o.label} accessibilityRole="button" style={[styles.option, picked[i]?.includes(o.label) ? styles.optionPicked : null]} disabled={busy} onPress={() => pick(i, o.label, Boolean(q.multiSelect))}>
              <Text style={styles.optionLabel}>{withoutMirrorPlaceholders(o.label)}</Text>
              {o.description ? <Text style={styles.hint}>{withoutMirrorPlaceholders(o.description)}</Text> : null}
            </Pressable>
          ))}
        </View>
      ))}
      {oneTap ? null : (
        <Pressable accessibilityRole="button" style={styles.primary} disabled={busy || questions.some((_, i) => !picked[i]?.length)} onPress={() => onAnswer(questions.map((_, i) => picked[i] ?? []))}>
          <Text style={styles.primaryText}>Send answer</Text>
        </Pressable>
      )}
    </>
  );
}

function Choices({ options, busy, onPick }: { options: string[]; busy: boolean; onPick: (option: string) => void }) {
  return (
    <>
      {options.map((option) => (
        <Pressable key={option} accessibilityRole="button" style={styles.option} disabled={busy} onPress={() => onPick(option)}>
          <Text style={styles.optionLabel}>{option}</Text>
        </Pressable>
      ))}
    </>
  );
}

/** One ask of a cloud chat: its questions, its permission prompt or its plan. `away`: shown outside its chat, so there is nothing below to type in. */
export function CloudAskCard({ ask, busy, onAnswer, away = false }: { ask: PhoneCloudAsk; busy: boolean; onAnswer: (answer: string | TurnAnswer) => void; away?: boolean }) {
  const content = ask.content;
  if (content?.kind === 'question') {
    return (
      <View style={styles.ask}>
        <QuestionPicker questions={content.questions} busy={busy} onAnswer={(picked) => onAnswer({ decision: 'allow', values: picked.map((p) => p.join(', ')) })} />
      </View>
    );
  }
  return (
    <View style={styles.ask}>
      <Text style={styles.askText}>{ask.header}</Text>
      {content?.kind === 'permission' ? (
        <>
          <Text selectable style={local.command}>{content.detail}</Text>
          {content.cut ? <Text style={styles.error}>Not all of it is shown.</Text> : null}
        </>
      ) : null}
      {content?.kind === 'plan' ? <MarkdownText text={content.plan} tone="agent" /> : null}
      <Choices options={ask.options} busy={busy} onPick={onAnswer} />
      {content?.kind === 'plan' ? <Text style={styles.hint}>{away ? 'To change the plan, open the chat.' : 'To change the plan, send a message below.'}</Text> : null}
      {!content && ask.options.length === 0 ? <Text style={styles.hint}>{away ? 'Open the chat to type your answer.' : 'Type your answer below.'}</Text> : null}
    </View>
  );
}

const local = StyleSheet.create({
  command: { color: palette.text, fontFamily: 'Menlo', fontSize: 12, lineHeight: 17, marginVertical: 6 },
});
