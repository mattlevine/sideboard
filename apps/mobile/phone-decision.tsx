import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { schemaDecisionPrompt } from './phone-outbound';
import { palette, styles } from './styles';
import type { PhoneDecisionField, PhoneListDecision } from './phone-prompts';

function shownText(reason: string | undefined, value: string | undefined): string {
  const text = value?.trim() ?? '';
  if (!text) return '';
  if (reason?.includes(text)) return '';
  return text;
}

function fieldValues(fields: PhoneDecisionField[] | undefined): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of fields ?? []) values[field.name] = field.value ?? '';
  return values;
}

export function DecisionFields({
  decision,
  busy,
  reason,
  onSubmit,
}: {
  decision: PhoneListDecision;
  busy: boolean;
  reason: string | undefined;
  onSubmit: (text: string) => void;
}) {
  const fields = decision.fields ?? [];
  const key = [
    decision.kind,
    decision.id,
    ...fields.map((field) =>
      [
        field.name,
        field.label,
        field.type ?? '',
        field.required ? '1' : '0',
        field.value ?? '',
        (field.options ?? []).join('\u0002'),
      ].join('\u0001'),
    ),
  ].join('\u0003');
  const [seen, setSeen] = useState(key);
  const [values, setValues] = useState<Record<string, string>>(() => fieldValues(fields));
  // A form whose fields did not come through: ask for a written answer, never
  // a bare Submit that would tell the agent nothing was filled in.
  const noFields = decision.kind === 'schema' && fields.length === 0;
  const [answer, setAnswer] = useState('');
  if (seen !== key) {
    setSeen(key);
    setValues(fieldValues(fields));
    setAnswer('');
  }
  const ready = noFields
    ? Boolean(answer.trim())
    : fields.every((field) => !field.required || (values[field.name] ?? '').trim());
  const summary = shownText(reason, decision.summary);
  const label = decision.kind === 'artifact' ? 'Acknowledge' : 'Submit';
  const text = noFields
    ? schemaDecisionPrompt(decision.title, [{ label: 'Answer', value: answer }], decision.omitted)
    : fields.length
      ? schemaDecisionPrompt(
          decision.title,
          fields.map((field) => ({ label: field.label, value: values[field.name] ?? '' })),
          decision.omitted,
        )
      : decision.text;
  return (
    <>
      {summary ? (
        <Text style={styles.optionDesc} numberOfLines={3}>
          {summary}
        </Text>
      ) : null}
      {fields.map((field) => {
        const current = values[field.name] ?? '';
        const set = (next: string) => setValues((prev) => ({ ...prev, [field.name]: next }));
        return (
          <View key={field.name} style={list.field}>
            <Text style={list.header}>
              {field.label}
              {field.required ? <Text style={list.required}>  Required</Text> : null}
            </Text>
            {field.options?.length ? (
              <View style={list.options}>
                {field.options.map((option) => {
                  const selected = current === option;
                  return (
                    <Pressable
                      key={option}
                      style={[list.optionChip, selected ? list.optionOn : null]}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      accessibilityLabel={option}
                      onPress={() => set(option)}
                    >
                      <Text style={styles.optionLabel}>{option}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : field.type === 'boolean' ? (
              <View style={list.decisions}>
                {(
                  [
                    ['true', 'Yes'],
                    ['false', 'No'],
                  ] as const
                ).map(([value, name]) => {
                  const selected = current === value;
                  return (
                    <Pressable
                      key={value}
                      style={[list.decision, selected ? list.optionOn : null]}
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      accessibilityLabel={`${field.label} ${name}`}
                      onPress={() => set(value)}
                    >
                      <Text style={styles.optionLabel}>{name}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <TextInput
                value={current}
                editable={!busy}
                onChangeText={set}
                placeholder={field.required ? 'Required' : ''}
                placeholderTextColor={palette.muted}
                keyboardType={field.type === 'number' || field.type === 'integer' ? 'numeric' : 'default'}
                autoCapitalize="sentences"
                autoCorrect
                style={list.input}
                accessibilityLabel={field.label}
              />
            )}
          </View>
        );
      })}
      {noFields ? (
        <View style={list.field}>
          <Text style={styles.optionDesc}>
            This form’s fields did not come through. Answer in your own words, or open the chat.
          </Text>
          <TextInput
            value={answer}
            editable={!busy}
            onChangeText={setAnswer}
            placeholder="Your answer"
            placeholderTextColor={palette.muted}
            multiline
            autoCapitalize="sentences"
            autoCorrect
            style={[list.input, list.answer]}
            accessibilityLabel={`Answer for ${decision.title}`}
          />
        </View>
      ) : null}
      <Pressable
        style={[list.allow, !ready || busy ? list.blocked : null]}
        disabled={busy || !ready || !text.trim()}
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => onSubmit(text)}
      >
        <Text style={[styles.optionLabel, list.allowLabel]}>{label}</Text>
      </Pressable>
    </>
  );
}

const list = StyleSheet.create({
  header: {
    color: palette.secondary,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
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
  allow: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.accent,
    backgroundColor: palette.accentDim,
    paddingHorizontal: 12,
  },
  allowLabel: { fontWeight: '600' },
  field: { gap: 6 },
  answer: { minHeight: 88, textAlignVertical: 'top' },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  optionChip: {
    minHeight: 36,
    justifyContent: 'center',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.bg,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  optionOn: {
    borderColor: palette.accent,
    backgroundColor: palette.accentDim,
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: palette.border,
    borderRadius: 8,
    backgroundColor: palette.bg,
    color: palette.text,
    fontSize: 15,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  required: { color: palette.muted, fontSize: 12, fontWeight: '500' },
  blocked: { opacity: 0.45 },
});
