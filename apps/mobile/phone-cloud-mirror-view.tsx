import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { cloudDocsIn, cloudNotesIn, type CloudDoc } from '../../packages/core/src/cloud/cloud-docs';
import { withoutMirrorPlaceholders } from '../../packages/core/src/cloud/mirror-wire';
import type { TurnAnswer } from '../../packages/core/src/cloud/turn-ask';
import { unsentIn } from '../../packages/core/src/cloud/client/unsent';
import { formatPlanQuestionAnswers } from '../../packages/core/src/plan/ask-user';
import { MarkdownText } from './markdown';
import { CloudAskCard, QuestionPicker } from './phone-cloud-ask-card';
import { CloudDocSheet } from './phone-cloud-doc';
import { ANSWER_WAITING } from './phone-cloud-asks';
import { PhoneCloudUnsent } from './phone-cloud-unsent-view';
import { PhoneCloudIcons, type PhoneCloudBadge } from './phone-cloud-icons';
import { PHONE_CHAT_NOTE, phoneCloudLines, type PhoneCloudLine } from './phone-cloud-lines';
import { onCloudPushOpened } from './phone-cloud-alerts';
import { answerCloudChat, dismissCloudSend, readCloudChatExtras, readCloudChatPage, refreshPhoneCloud, savedCloudChat, sendToCloudChat, stopCloudChat } from './phone-cloud';
import type { PhoneChatExtras, PhoneChatPage, PhoneSent } from './phone-cloud-actions';
import { phoneAnswerWaiting, phoneCloudAsks, phoneCloudTurn, phoneMacAsk, phoneMacNote, phoneOutgoing, typedInSheet, type PhoneChatRef, type PhoneCloudAsk, type PhoneMacAsk } from './phone-cloud-chat';
import { withNewestPage, withOlderPage, type ShownChat } from './phone-cloud-mirror';
import { phonePlan } from './phone-one-list';
import { phoneAsOf } from './phone-cloud-view';
import type { PhoneCloudView } from './phone-cloud';
import { palette, styles } from './styles';

const EVERY_MS = 4000;

/**
 * A chat opened from the one list with the Mac not in the way
 * (docs/system/self-hosted-cloud.md §25.7, C10): the Mac's chats from the
 * host's copy, and cloud workspaces' chats. Reading wakes nothing. A message
 * for a Mac chat waits for the Mac; one for a cloud chat wakes its machine.
 */
export function PhoneCloudChat({ chat, relayUrl, sessionTokens, view, onClose, handOver }: { chat: PhoneChatRef; relayUrl: string; sessionTokens: string[]; view: PhoneCloudView; onClose: () => void; handOver: (typed: { draft: string; busy: boolean; plan: boolean }) => void }) {
  const [shown, setShown] = useState<ShownChat | null>(null);
  const [page, setPage] = useState<PhoneChatPage | null>(null);
  const [extras, setExtras] = useState<PhoneChatExtras>({ queue: [], state: { ops: [], opsDone: [] }, sends: [] });
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState<PhoneCloudLine | null>(null);
  const [typed] = useState(() => typedInSheet(chat.chatId));
  const [draft, setDraft] = useState(typed.kept);
  useEffect(() => typed.opened(), [typed]);
  const [busy, setBusy] = useState(false);
  const [sendNote, setSendNote] = useState('');
  const [planPick, setPlanPick] = useState<boolean | null>(null);
  const [doc, setDoc] = useState<CloudDoc | null>(null);
  const open = useRef(true);
  const refreshing = useRef(false);
  // The app hands a new array on every render: the timer and the reads follow what is in it.
  const tokens = sessionTokens.join(',');
  const macRow = chat.kind === 'mac' ? view.mirror.rows.find((r) => r.chats.some((c) => c.chatId === chat.chatId)) : undefined;
  const entry = macRow?.chats.find((c) => c.chatId === chat.chatId);
  const place = chat.kind === 'cloud' ? view.places[chat.workspaceId] : undefined;
  /** Went back to the Mac while open, with no copy in the cloud: the sheet stays, and a message waits for the Mac. */
  const onMac = chat.kind === 'mac' && chat.moved === true && entry === undefined;
  const listed = chat.kind === 'mac' ? chat.moved === true || entry !== undefined : (place?.chatIds.includes(chat.chatId) ?? false);
  const moved = entry?.updatedAt ?? place?.chats?.find((c) => c.id === chat.chatId)?.updatedAt;

  const read = useCallback(async () => {
    void readCloudChatExtras(chat).then((next) => open.current && setExtras(next));
    try {
      const next = await readCloudChatPage(relayUrl, sessionTokens, chat);
      if (!open.current) return;
      setPage(next);
      // A Mac chat gone from the cloud leaves nothing of it on screen.
      setShown((now) => (next ? withNewestPage(now, next) : chat.kind === 'mac' ? null : now));
      setSaved(false);
      setNote(next ? null : onMac ? PHONE_CHAT_NOTE.onMac : chat.kind === 'mac' ? PHONE_CHAT_NOTE.gone : PHONE_CHAT_NOTE.noCopy);
      setLoading(false);
    } catch {
      if (!open.current) return;
      setSaved(true);
      setNote(PHONE_CHAT_NOTE.unreachable);
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat.chatId, chat.kind, onMac, relayUrl, tokens]);

  // The other side leads now: its pages are numbered its own way, so what was read starts over.
  useEffect(() => {
    setShown(null);
    setPage(null);
    setNote(null);
    setLoading(true);
  }, [chat.kind]);

  // The page saved on this phone at once (Mac chats), then the host's; again when the chat moves on.
  useEffect(() => {
    open.current = true;
    if (chat.kind === 'mac')
      void savedCloudChat(chat.chatId).then((kept) => {
        if (open.current && kept) setShown((now) => now ?? (setSaved(true), withNewestPage(null, kept)));
      });
    return () => {
      open.current = false;
    };
  }, [chat.chatId, chat.kind]);

  useEffect(() => {
    void read();
  }, [read, moved, view.connected, view.pending]);

  // While it is on screen: what waits on the person, what became of a message, and a running turn's text.
  useEffect(() => {
    const timer = setInterval(() => {
      // Out of reach, one pass can outlast the interval: never two at once.
      if (refreshing.current) return;
      refreshing.current = true;
      void refreshPhoneCloud(relayUrl, sessionTokens)
        .then(read)
        .catch(() => undefined)
        .finally(() => (refreshing.current = false));
    }, EVERY_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read, relayUrl, tokens]);

  // A chat that moved to the Mac opens there once it can: not while something here is typed or sending, or Plan is on.
  useEffect(() => handOver({ draft, busy, plan: plan.on }));

  // Deleted with the list (Lock, removal) or no longer listed: nothing of it stays on screen.
  useEffect(() => {
    if (!listed) onClose();
  }, [listed, onClose]);

  const start = shown?.from ?? 0;
  const loadOlder = () =>
    void readCloudChatPage(relayUrl, sessionTokens, chat, start).then(
      (next) => (next ? setShown((now) => now && withOlderPage(now, next)) : setNote(PHONE_CHAT_NOTE.older)),
      () => setNote(PHONE_CHAT_NOTE.unreachable),
    );
  const messages = shown?.messages ?? [];
  const docs = cloudDocsIn(messages);
  const notes = chat.kind === 'cloud' ? cloudNotesIn(messages).slice(-3) : [];
  const outgoing = phoneOutgoing(chat, extras.state, extras.queue, messages, extras.sends);
  const macAsk = chat.kind === 'mac' && page ? phoneMacAsk({ messages, status: page.status }, entry?.waits ?? false, outgoing) : null;
  const cloudAsks = chat.kind === 'cloud' ? phoneCloudAsks(extras.row, chat.chatId) : [];
  const turnId = chat.kind === 'cloud' ? phoneCloudTurn(extras.row, chat.chatId) : null;
  const waits = (askId: string) => chat.kind === 'cloud' && phoneAnswerWaiting(extras.state.ops, chat.workspaceId, askId);
  const unsent = chat.kind === 'cloud' && extras.row ? unsentIn(extras.row, extras.state.ops).find((u) => u.chatId === chat.chatId) : undefined;
  // Only a workspace that honours Plan mode reports it: an older one gets no switch, so it is never sent one.
  const rowPlan = chat.kind === 'cloud' ? extras.row?.chats[chat.chatId]?.planMode : undefined;
  const saidPlan = useRef(false);
  if (rowPlan !== undefined) saidPlan.current = rowPlan;
  const plan = phonePlan(chat.kind, planPick, rowPlan, saidPlan.current);
  // The chat's own mode changed (sent, or a plan approved): the switch follows it again. A chat that moved to the Mac
  // has no row to say it, and keeps what was set.
  useEffect(() => {
    if (rowPlan !== undefined) setPlanPick(null);
  }, [rowPlan]);
  /** A question with nothing to tap is answered by what is typed. */
  const typedAsk = cloudAsks.find((a) => !a.content && a.options.length === 0);
  // Its answer is on the way: typing another would answer it twice.
  const held = typedAsk !== undefined && waits(typedAsk.askId);
  const macNote = chat.kind === 'mac' ? phoneMacNote(page?.status, macRow?.macOnline ?? false) : null;
  // With nothing to read, what came of the read is the screen's text, not an icon beside an empty one.
  const empty = messages.length === 0 && outgoing.length === 0;
  const badges: PhoneCloudBadge[] = phoneCloudLines({
    saved: saved && shown !== null,
    stoppedAsOf: page && !page.live && page.at ? phoneAsOf(page.at) : null,
    macNote,
    note: empty || (unsent && !saved) ? null : note,
  });
  if (unsent) badges.push({ key: 'unsent', icon: 'unsent', label: 'Message not delivered', needsYou: true, body: <PhoneCloudUnsent item={unsent} relayUrl={relayUrl} sessionTokens={sessionTokens} onDone={() => void read()} inChat /> });

  /** `say`: what to show for a result that is not plainly done. */
  const notSent = (result: PhoneSent) => (result.view === 'refused' ? `Not sent: ${result.reason ?? 'refused'}.` : '');
  const act = async (what: () => Promise<PhoneSent>, done?: () => void, say: (result: PhoneSent) => string = notSent) => {
    setBusy(true);
    setSendNote('');
    try {
      const result = await what();
      setSendNote(say(result));
      if (result.view !== 'refused') done?.();
    } catch (err) {
      setSendNote(`Not sent: ${err instanceof Error ? err.message : 'something went wrong'}.`);
    } finally {
      setBusy(false);
      void read();
    }
  };
  const answerCloud = async (ask: PhoneCloudAsk, answer: string | TurnAnswer, done?: () => void) => {
    if (chat.kind !== 'cloud') return;
    await act(() => answerCloudChat(relayUrl, sessionTokens, chat.workspaceId, chat.chatId, ask.askId, answer), done, (result) =>
      // An answer has no bubble of its own: a queued one is said here, or the tap looks dead.
      result.view === 'queued' ? 'Not sent yet. It goes when the workspace is reachable.' : notSent(result),
    );
  };
  const send = () => {
    const text = draft.trim();
    if (!text || held || plan.held) return;
    void typed.send(text, async () => {
      let sent = false;
      const done = () => {
        sent = true;
        setDraft('');
      };
      if (typedAsk) await answerCloud(typedAsk, text, done);
      else await act(() => sendToCloudChat(relayUrl, sessionTokens, chat, text, undefined, planPick ?? undefined), done);
      return sent;
    });
  };

  // A tapped cloud push is about Needs you, which this sheet covers: close it, keeping what was typed for next time.
  useEffect(
    () =>
      onCloudPushOpened(() => {
        typed.closedByPush(draft);
        onClose();
      }),
    [typed, draft, onClose],
  );

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={local.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={local.head}>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
            <Text style={styles.link}>Close</Text>
          </Pressable>
          <Text style={local.title} numberOfLines={1}>
            {chat.title}
          </Text>
          {turnId && chat.kind === 'cloud' ? (
            <Pressable accessibilityRole="button" disabled={busy} hitSlop={8} onPress={() => void act(() => stopCloudChat(relayUrl, sessionTokens, chat.workspaceId, chat.chatId, turnId), undefined, (result) => result.reason ?? '')}>
              <Text style={styles.link}>Stop</Text>
            </Pressable>
          ) : null}
        </View>
        <ScrollView style={styles.transcript} contentContainerStyle={styles.listPad} keyboardShouldPersistTaps="handled">
          {start > 0 ? (
            <Pressable accessibilityRole="button" onPress={loadOlder}>
              <Text style={styles.hint}>Older messages</Text>
            </Pressable>
          ) : null}
          {messages.map((m, i) => (
            <View key={start + i} style={[styles.bubble, m.role === 'user' ? styles.user : null]}>
              <MarkdownText text={withoutMirrorPlaceholders(m.text)} tone={m.role === 'user' ? 'user' : 'agent'} />
              {cloudDocsIn([m]).map((d) => (
                // The newest version, with every earlier piece of a log.
                <Pressable key={d.id} accessibilityRole="button" hitSlop={8} onPress={() => setDoc(docs.find((x) => x.id === d.id) ?? d)}>
                  <Text style={styles.link}>{d.title}</Text>
                </Pressable>
              ))}
            </View>
          ))}
          {outgoing.map((o) => (
            <View key={o.id} style={[styles.bubble, styles.user]}>
              <Text style={local.text}>{o.text}</Text>
              <Text style={o.failed ? styles.error : styles.hint}>{o.note}</Text>
              {o.failed ? (
                <Pressable accessibilityRole="button" hitSlop={8} onPress={() => void dismissCloudSend(o.id, chat.chatId).then(read)}>
                  <Text style={styles.link}>Dismiss</Text>
                </Pressable>
              ) : null}
            </View>
          ))}
          {macAsk ? (
            <MacQuestion key={macAsk.binding} ask={macAsk} busy={busy} onAnswer={(text) => void act(() => sendToCloudChat(relayUrl, sessionTokens, chat, text, macAsk.binding))} />
          ) : null}
          {cloudAsks.map((ask) => (
            <View key={ask.askId}>
              <CloudAskCard ask={ask} busy={busy || waits(ask.askId)} onAnswer={(answer) => answerCloud(ask, answer)} />
              {waits(ask.askId) ? <Text style={styles.hint}>{ANSWER_WAITING}</Text> : null}
            </View>
          ))}
          {notes.map((n) => (
            <Text key={n.id} style={styles.hint}>
              {n.reason === 'input-required' ? 'Waits on you' : 'For your orchestrator'}: {n.message}
            </Text>
          ))}
          {loading ? <Text style={styles.hint}>Loading…</Text> : null}
          {empty && note && !(unsent && !saved) ? <Text style={styles.hint}>{note.text}</Text> : null}
        </ScrollView>
        <View style={styles.composerShell}>
          <PhoneCloudIcons badges={badges} />
          {plan.held ? <Text style={styles.hint}>Plan mode cannot be sent to your Mac from here. Turn Plan off to send.</Text> : null}
          {sendNote && !(sendNote.startsWith('Not sent yet') && cloudAsks.some((a) => waits(a.askId))) ? <Text style={styles.error}>{sendNote}</Text> : null}
          <View style={styles.composerBox}>
            <TextInput
              style={styles.composerInput}
              value={draft}
              onChangeText={setDraft}
              multiline
              placeholder={chat.kind === 'mac' ? 'Message (waits for your Mac)' : 'Message'}
              placeholderTextColor={palette.muted}
            />
            <View style={styles.composerActions}>
              {rowPlan !== undefined || plan.on ? (
                <Pressable accessibilityRole="switch" accessibilityState={{ checked: plan.on }} accessibilityLabel="Plan mode" style={[local.chip, plan.on && local.chipOn]} onPress={() => setPlanPick(!plan.on)}>
                  <Text style={local.chipText}>Plan</Text>
                </Pressable>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel="Send" style={[styles.send, busy || held || plan.held || !draft.trim() ? styles.sendDisabled : null]} disabled={busy || held || plan.held || !draft.trim()} onPress={send}>
                <Text style={styles.sendText}>↑</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
      {doc ? <CloudDocSheet doc={doc} onClose={() => setDoc(null)} /> : null}
    </Modal>
  );
}

/** A Mac chat's question: its answers go back as the message the composer would send. */
function MacQuestion({ ask, busy, onAnswer }: { ask: PhoneMacAsk; busy: boolean; onAnswer: (text: string) => void }) {
  return (
    <View style={styles.ask}>
      <QuestionPicker questions={ask.questions} busy={busy} onAnswer={(picked) => onAnswer(formatPlanQuestionAnswers(ask.questions, picked.map((selected, questionIndex) => ({ questionIndex, selected }))))} />
    </View>
  );
}

/** As the app's other full-screen sheets (chat-ui.tsx). */
const local = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg, paddingTop: 54 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 8 },
  title: { flex: 1, color: palette.text, fontSize: 16, fontWeight: '600' },
  text: { color: palette.text, fontSize: 16, lineHeight: 22 },
  chip: { marginRight: 'auto', alignSelf: 'center', borderWidth: 1, borderColor: palette.border, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 },
  chipOn: { borderColor: palette.accent, backgroundColor: '#143044' },
  chipText: { color: palette.secondary, fontSize: 12, fontWeight: '600' },
});
