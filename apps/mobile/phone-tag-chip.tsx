import { Pressable, Text } from 'react-native';
import { styles } from './styles';

/** Workspace tag: a pill in the picker and Tagged filter row, muted `#tag` text on a workspace row. */
export function TagChip({
  tag,
  selected,
  filtering,
  remove,
  plain,
  onPress,
}: {
  tag: string;
  selected: boolean;
  filtering: boolean;
  remove?: boolean;
  /** On a workspace row a tag is muted `#tag` text; pills are for the picker. */
  plain?: boolean;
  onPress: () => void;
}) {
  const label = remove
    ? `Clear tag ${tag}`
    : selected
      ? `Stop filtering by ${tag}`
      : filtering
        ? `Also require ${tag}`
        : `Show workspaces tagged ${tag}`;
  if (plain) {
    return (
      <Pressable
        onPress={onPress}
        hitSlop={6}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected }}
      >
        <Text style={[styles.tagPlain, selected && styles.tagPlainSelected]}>
          <Text style={styles.tagHash}>#</Text>
          {tag}
        </Text>
      </Pressable>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      style={[styles.tag, (selected || remove) && styles.tagSelected]}
    >
      <Text style={[styles.tagText, (selected || remove) && styles.tagTextSelected]}>{tag}</Text>
      {remove ? <Text style={styles.tagRemove}>×</Text> : null}
    </Pressable>
  );
}
