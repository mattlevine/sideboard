import { Text } from 'react-native';
import { styles } from './styles';

/** The Lead's role under its row title: one line, truncated. The full role stays in Settings on the Mac. */
export function LeadRoleLine({ chat }: { chat: { lead?: boolean; role?: string } }) {
  if (!chat.lead || !chat.role) return null;
  return (
    <Text style={[styles.preview, styles.previewNeed, { marginTop: 2 }]} numberOfLines={1}>
      {chat.role}
    </Text>
  );
}
