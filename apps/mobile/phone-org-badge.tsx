/** Orchestration row badge: subtree size and its most urgent state (the desktop sidebar's badge). */
import { StyleSheet, Text, View } from 'react-native';
import { palette, styles } from './styles';

export type PhoneOrgUrgency = 'blocked' | 'running' | 'idle';

export type PhoneOrgRollup = {
  workspaces: number;
  orchestrators: number;
  urgency: PhoneOrgUrgency;
};

/** "2 workspaces, 1 orchestrator · most urgent: blocked" — same words as the desktop badge. */
export function orgRollupLabel(org: PhoneOrgRollup): string {
  const parts = [
    org.workspaces ? `${org.workspaces} workspace${org.workspaces === 1 ? '' : 's'}` : null,
    org.orchestrators ? `${org.orchestrators} orchestrator${org.orchestrators === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  return `${parts.join(', ')} · most urgent: ${org.urgency}`;
}

export function OrgRollupBadge({ org }: { org: PhoneOrgRollup }) {
  const total = org.workspaces + org.orchestrators;
  if (total <= 0) return null;
  const dot = org.urgency === 'blocked' ? styles.dotWarn : org.urgency === 'running' ? styles.dotRun : badgeStyle.dotIdle;
  return (
    <View style={styles.tag} accessible accessibilityLabel={orgRollupLabel(org)}>
      <View style={[styles.dot, dot]} />
      <Text style={styles.tagText}>{total}</Text>
    </View>
  );
}

const badgeStyle = StyleSheet.create({
  dotIdle: { backgroundColor: palette.muted },
});
