import { useMemo } from 'react';
import { Linking, Platform, StyleSheet, Text, type StyleProp, type TextStyle } from 'react-native';
import { chatMarkdown } from './chat-markdown';
import { parseInlineRuns } from './inline-markdown';

const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** The words a screen reader says for a markdown label: no backticks or asterisks. */
export function inlineMarkdownPlain(text: string | undefined): string | undefined {
  if (!text) return text;
  return parseInlineRuns(chatMarkdown, text)
    .map((run) => run.text)
    .join('');
}

/**
 * An ask's header, question, or option text with its chat markdown: bold,
 * italics, code spans, links, and bullet lines, inside one `<Text>` so
 * `numberOfLines` still clamps it.
 *
 * Links are drawn as links. They open only with `openLinks`; inside an option
 * leave it off so the tap stays the option's.
 */
export function InlineMarkdownText({
  text,
  style,
  numberOfLines,
  openLinks = false,
  raw = false,
}: {
  text: string;
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
  openLinks?: boolean;
  /** Draw the text as-is: a reason that is not an agent's markdown (a permission, a plan). */
  raw?: boolean;
}) {
  const runs = useMemo(() => (raw ? [{ text }] : parseInlineRuns(chatMarkdown, text)), [raw, text]);
  return (
    <Text style={style} numberOfLines={numberOfLines}>
      {runs.map((run, index) => {
        const runStyle = [
          run.bold ? inline.bold : null,
          run.italic ? inline.italic : null,
          run.strike ? inline.strike : null,
          run.code ? inline.code : null,
          run.href ? inline.link : null,
        ];
        const href = run.href;
        const onPress = openLinks && href && isWebUrl(href) ? () => void Linking.openURL(href) : undefined;
        return (
          <Text key={index} style={runStyle} onPress={onPress}>
            {run.text}
          </Text>
        );
      })}
    </Text>
  );
}

/** Same colors as the chat's markdown-styles (strong, em, s, link, code_inline). */
const inline = StyleSheet.create({
  bold: { fontWeight: '600', color: '#ededed' },
  italic: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through', color: '#9b9b9b' },
  link: { color: '#3794ff', textDecorationLine: 'underline' },
  code: {
    fontFamily: mono,
    color: '#c6c6c6',
    backgroundColor: '#0e0e0e',
  },
});
