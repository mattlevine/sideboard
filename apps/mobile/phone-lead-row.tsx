import { StyleSheet, Text } from 'react-native';
import { palette } from './styles';

/** The Lead's role under its row title: one line, truncated. The full role stays in Settings on the Mac. */
export function LeadRoleLine({ chat }: { chat: { lead?: boolean; role?: string } }) {
  if (!chat.lead || !chat.role) return null;
  return (
    <Text style={style.role} numberOfLines={1}>
      {chat.role}
    </Text>
  );
}

const style = StyleSheet.create({
  role: { color: palette.secondary, fontSize: 13, lineHeight: 18, marginTop: 2 },
});
