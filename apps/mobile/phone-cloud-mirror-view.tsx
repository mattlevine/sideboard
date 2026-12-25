import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { withoutMirrorPlaceholders, type MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import { MarkdownText } from './markdown';
import { readCloudChat, savedCloudChat } from './phone-cloud';
import { phoneMirrorProjects, type PhoneMirrorChatRow } from './phone-cloud-view';
import type { PhoneCloudView } from './phone-cloud';
import { palette, styles } from './styles';

/**
 * The Mac's workspaces and chats from the cloud host's copy (docs/system/self-hosted-cloud.md
 * §25.7, F12), under their projects, and a chat's transcript. Read only: it
 * wakes nothing, and sending is C10.
 */
export function PhoneCloudMirrorList({ relayUrl, sessionTokens, view }: { relayUrl: string; sessionTokens: string[]; view: PhoneCloudView }) {
  const [open, setOpen] = useState<PhoneMirrorChatRow | null>(null);
  const projects = phoneMirrorProjects(view.mirror, view.connected);
  return (
    <View>
      {projects.map((project) => (
        <View key={project.id}>
          <Text style={styles.projectName} numberOfLines={1}>
            {project.project}
          </Text>
          {project.workspaces.map((w) => (
            <View key={w.id}>
              <Text style={styles.hint} numberOfLines={1}>
                {w.title} · {w.meta}
              </Text>
              {w.chats.map((chat) => (
                <Pressable key={chat.chatId} accessibilityRole="button" style={styles.row} onPress={() => setOpen(chat)}>
                  <View style={styles.rowMain}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {chat.title}
                    </Text>
                    {chat.meta ? <Text style={styles.hint}>{chat.meta}</Text> : null}
                  </View>
                </Pressable>
              ))}
            </View>
          ))}
        </View>
      ))}
      {open ? <PhoneCloudChat key={open.chatId} chat={open} relayUrl={relayUrl} sessionTokens={sessionTokens} view={view} onClose={() => setOpen(null)} /> : null}
    </View>
  );
}

function PhoneCloudChat({ chat, relayUrl, sessionTokens, view, onClose }: { chat: PhoneMirrorChatRow; relayUrl: string; sessionTokens: string[]; view: PhoneCloudView; onClose: () => void }) {
  const [page, setPage] = useState<MirrorTranscript | null>(null);
  const [older, setOlder] = useState<MirrorTranscript['messages']>([]);
  const [from, setFrom] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  const [note, setNote] = useState('Loading…');
  const updatedAt = view.mirror.rows.flatMap((r) => r.chats).find((c) => c.chatId === chat.chatId)?.updatedAt;
  const listed = updatedAt !== undefined;

  // The saved page at once, then the host's; again when the chat moves on.
  useEffect(() => {
    let live = true;
    void savedCloudChat(chat.chatId).then((kept) => {
      if (live && kept) setPage((now) => now ?? (setSaved(true), kept));
    });
    void readCloudChat(relayUrl, sessionTokens, chat.chatId).then(
      (next) => {
        if (!live) return;
        setPage(next);
        setSaved(false);
        setNote(next ? '' : 'This chat is no longer in your cloud.');
      },
      () => {
        if (!live) return;
        setSaved(true);
        setNote('Your cloud host is not reachable.');
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.chatId, updatedAt, view.connected]);

  // Deleted with the list (Lock, removal) or no longer mirrored: nothing of it stays on screen.
  useEffect(() => {
    if (!listed) onClose();
  }, [listed, onClose]);

  const start = from ?? page?.from ?? 0;
  const loadOlder = () =>
    void readCloudChat(relayUrl, sessionTokens, chat.chatId, start).then(
      (next) => {
        if (!next) return;
        setOlder((now) => [...next.messages, ...now]);
        setFrom(next.from);
      },
      () => setNote('Your cloud host is not reachable.'),
    );
  const messages = page ? [...older, ...page.messages] : [];

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={local.screen}>
        <View style={local.head}>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
            <Text style={styles.link}>Close</Text>
          </Pressable>
          <Text style={local.title} numberOfLines={1}>
            {chat.title}
          </Text>
        </View>
        <ScrollView style={styles.transcript} contentContainerStyle={styles.listPad}>
          {saved && page ? <Text style={styles.hint}>Saved on this phone.</Text> : null}
          {page && (from === null ? page.more : start > 0) ? (
            <Pressable accessibilityRole="button" onPress={loadOlder}>
              <Text style={styles.hint}>Older messages</Text>
            </Pressable>
          ) : null}
          {messages.map((m, i) => (
            <View key={start + i} style={[styles.bubble, m.role === 'user' ? styles.user : null]}>
              <MarkdownText text={withoutMirrorPlaceholders(m.text)} tone={m.role === 'user' ? 'user' : 'agent'} />
            </View>
          ))}
          {note ? <Text style={styles.hint}>{note}</Text> : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

/** As the app's other full-screen sheets (chat-ui.tsx). */
const local = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg, paddingTop: 54 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 8 },
  title: { flex: 1, color: palette.text, fontSize: 16, fontWeight: '600' },
});
