import { Pressable, Text, View } from 'react-native';
import { cancelCloudNewChat, dismissCloudNewChat } from './phone-cloud';
import type { PhoneNewChat } from './phone-cloud-new';
import { phoneStartingText } from './phone-cloud-why';
import { styles } from './styles';

/** What was asked for with the Mac off and has not started: where it will be listed, saying why. */
export function PhoneStartingRows({ chats, blocked }: { chats: PhoneNewChat[]; blocked?: string }) {
  return (
    <>
      {chats.map((chat) => (
        <View key={chat.chatId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle} numberOfLines={1}>{chat.text}</Text>
            <Text style={chat.failed ? styles.error : styles.hint}>{phoneStartingText(chat, blocked)}</Text>
          </View>
          <Pressable accessibilityRole="button" onPress={() => void (chat.failed ? dismissCloudNewChat : cancelCloudNewChat)(chat.chatId)}>
            <Text style={styles.link}>{chat.failed ? 'Dismiss' : 'Cancel'}</Text>
          </Pressable>
        </View>
      ))}
    </>
  );
}
