import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { CLOUD_HARNESSES, SHIPPED_HARNESSES, type CloudHarnessId } from '../../packages/core/src/cloud/harnesses';
import { dismissCloudNewChat, startCloudChat } from './phone-cloud';
import type { PhoneCloudView } from './phone-cloud-core';
import { phoneStartingText } from './phone-cloud-why';
import { palette, styles } from './styles';

/**
 * New chat in your cloud (docs/system/self-hosted-cloud.md §25.7, C11): a new
 * workspace from the default branch or a typed one, with its first message.
 * Works with the Mac off; the ones still starting are listed until they have.
 */
export function PhoneCloudNew({ relayUrl, sessionTokens, view }: { relayUrl: string; sessionTokens: string[]; view: PhoneCloudView }) {
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState('');
  const [harness, setHarness] = useState<CloudHarnessId>('claude');
  const [branch, setBranch] = useState('');
  const [text, setText] = useState('');
  const projects = view.mirror.projects ?? [];
  const starting = view.mirror.starting ?? [];
  // A host from before C11 lists no projects: say what to do rather than show nothing.
  const oldHost = view.mirror.oldHost === true;
  if (!view.deviceId || (!projects.length && !starting.length && !oldHost)) return null;
  const project = projects.find((p) => p.id === projectId) ?? projects[0];
  const chip = (key: string, label: string, on: boolean, pick: () => void) => (
    <Pressable key={key} accessibilityRole="button" accessibilityState={{ selected: on }} style={[local.chip, on && local.chipOn]} onPress={pick}>
      <Text style={local.chipText}>{label}</Text>
    </Pressable>
  );
  const start = () => {
    if (!project || !text.trim()) return;
    void startCloudChat(relayUrl, sessionTokens, { projectId: project.id, project: project.name, repo: project.repo, branch, harness, text });
    setText('');
    setBranch('');
    setOpen(false);
  };
  return (
    <>
      {projects.length ? (
        <Pressable accessibilityRole="button" style={styles.row} onPress={() => setOpen(true)}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>New chat in your cloud</Text>
            <Text style={styles.hint}>Works with your Mac off.</Text>
          </View>
        </Pressable>
      ) : null}
      {oldHost && !projects.length ? (
        <View style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>Update your cloud host</Text>
            <Text style={styles.hint}>To start chats here, run sideboard cloud deploy on your Mac.</Text>
          </View>
        </View>
      ) : null}
      {starting.map((chat) => (
        <View key={chat.chatId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle} numberOfLines={1}>{chat.text}</Text>
            <Text style={chat.failed ? styles.error : styles.hint}>
              {chat.project} · {phoneStartingText(chat, view.blocked)}
            </Text>
          </View>
          {chat.failed ? (
            <Pressable accessibilityRole="button" onPress={() => void dismissCloudNewChat(chat.chatId)}>
              <Text style={styles.link}>Dismiss</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
      <Modal visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <KeyboardAvoidingView style={local.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={local.head}>
            <Pressable accessibilityRole="button" onPress={() => setOpen(false)} hitSlop={8}>
              <Text style={styles.link}>Close</Text>
            </Pressable>
            <Text style={styles.rowTitle}>New chat in your cloud</Text>
          </View>
          <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
            <Text style={styles.label}>Project</Text>
            <View style={local.chips}>{projects.map((p) => chip(p.id, p.name, p.id === project?.id, () => setProjectId(p.id)))}</View>
            <Text style={styles.label}>Agent</Text>
            <View style={local.chips}>{[...SHIPPED_HARNESSES].map((id) => chip(id, CLOUD_HARNESSES[id].label, id === harness, () => setHarness(id)))}</View>
            <Text style={styles.label}>Branch</Text>
            <TextInput style={styles.input} value={branch} onChangeText={setBranch} placeholder="Default branch" placeholderTextColor={palette.muted} autoCapitalize="none" autoCorrect={false} />
            <Text style={styles.label}>First message</Text>
            <TextInput style={[styles.input, local.message]} value={text} onChangeText={setText} multiline textAlignVertical="top" />
            <Text style={styles.hint}>A new workspace on your cloud host, from the pushed branch. Your Mac makes its copy when it is back.</Text>
            <Pressable accessibilityRole="button" disabled={!text.trim()} style={[styles.primary, !text.trim() && styles.primaryDisabled]} onPress={start}>
              <Text style={styles.primaryText}>Start</Text>
            </Pressable>
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg, paddingTop: 56 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingHorizontal: 16, paddingBottom: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderColor: palette.border, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: palette.bg },
  chipOn: { borderColor: palette.accent, backgroundColor: palette.accentSoft },
  chipText: { color: palette.text, fontSize: 14 },
  message: { minHeight: 120 },
});
