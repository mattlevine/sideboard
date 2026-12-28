import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { cancelCloudNewChat, dismissCloudNewChat } from './phone-cloud';
import type { PhoneNewChat } from './phone-cloud-new';
import { phoneStartingText } from './phone-cloud-why';
import { styles } from './styles';

/** Longer than this may not fit the row's one line. */
const ONE_LINE = 24;

/**
 * Removing a row deletes the only copy of what was written, so all of it can be
 * shown first, and copied by holding it.
 */
function StartingRow({ chat, blocked }: { chat: PhoneNewChat; blocked?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.row}>
      <View style={styles.rowMain}>
        {/* Keyed: iOS does not always take `selectable` on a Text already drawn. */}
        <Text key={open ? 'all' : 'line'} style={styles.rowTitle} numberOfLines={open ? undefined : 1} selectable={open}>{chat.text}</Text>
        <Text style={chat.failed ? styles.error : styles.hint}>{phoneStartingText(chat, blocked)}</Text>
        {chat.text.length > ONE_LINE || chat.text.includes('\n') ? (
          <Pressable accessibilityRole="button" hitSlop={8} onPress={() => setOpen((now) => !now)}>
            <Text style={styles.link}>{open ? 'Show less' : 'Show all'}</Text>
          </Pressable>
        ) : null}
      </View>
      <Pressable accessibilityRole="button" onPress={() => void (chat.failed ? dismissCloudNewChat : cancelCloudNewChat)(chat.chatId)}>
        <Text style={styles.link}>{chat.failed ? 'Dismiss' : 'Cancel'}</Text>
      </Pressable>
    </View>
  );
}

/** What was asked for with the Mac off and has not started: where it will be listed, saying why. */
export function PhoneStartingRows({ chats, blocked }: { chats: PhoneNewChat[]; blocked?: string }) {
  return (
    <>
      {chats.map((chat) => (
        <StartingRow key={chat.chatId} chat={chat} blocked={blocked} />
      ))}
    </>
  );
}
