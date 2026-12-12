import { useEffect, useMemo, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { imageCacheKey, isImageMissing, peekImage, watchImage } from './media-cache';
import {
  PROOF_SIDES,
  proofAge,
  proofSendBackText,
  type PhoneProof,
  type PhoneProofPair,
  type PhoneProofSide,
} from './phone-proof-types';
import { palette, styles as shared } from './styles';

/** Pairs whose images load as soon as the tab opens. Older pairs wait for a tap (each image crosses the relay). */
const AUTOLOAD_PAIRS = 3;

/** A worktree image over `media`: undefined while asked, null when the Mac could not send it. */
function useProofImage(chatId: string, path: string | undefined, load: boolean, onRequest: (path: string, chatId: string) => void) {
  const key = path ? imageCacheKey(chatId, path) : '';
  const [url, setUrl] = useState<string | null | undefined>(() => (key ? peekImage(key) : null));
  useEffect(() => {
    if (!key) {
      setUrl(null);
      return;
    }
    setUrl(peekImage(key));
    return watchImage(key, setUrl);
  }, [key]);
  useEffect(() => {
    if (!key || !path || !load || peekImage(key) !== undefined) return;
    onRequest(path, chatId);
  }, [key, path, load, chatId, onRequest]);
  return { url, missing: key ? isImageMissing(key) : false };
}

function ProofShot({
  chatId,
  pair,
  side,
  label,
  load,
  onRequest,
  onOpen,
  onLoad,
}: {
  chatId: string;
  pair: PhoneProofPair;
  side: PhoneProofSide;
  label: string;
  load: boolean;
  onRequest: (path: string, chatId: string) => void;
  onOpen: () => void;
  onLoad: () => void;
}) {
  const path = pair[side];
  const { url, missing } = useProofImage(chatId, path, load, onRequest);
  const source = useMemo(() => (url ? { uri: url } : null), [url]);
  let body;
  if (!path) body = <Text style={styles.shotNote}>Not captured</Text>;
  else if (source) body = <Image source={source} style={styles.shotImage} resizeMode="contain" accessibilityLabel={`${pair.title}, ${label.toLowerCase()}`} />;
  else if (url === null) body = <Text style={styles.shotNote}>{missing ? 'No longer on this Mac' : 'Could not be shown'}</Text>;
  else if (load) body = <Text style={styles.shotNote}>Loading…</Text>;
  else body = <Text style={[styles.shotNote, styles.shotLoad]}>Tap to load</Text>;
  return (
    <View style={styles.shot}>
      <Text style={styles.side}>{label}</Text>
      <Pressable
        style={({ pressed }) => [styles.shotFrame, !path && styles.shotFrameEmpty, pressed && path ? styles.pressed : null]}
        disabled={!path}
        onPress={source ? onOpen : onLoad}
        accessibilityRole={source ? 'imagebutton' : 'button'}
        accessibilityLabel={source ? `${pair.title}, ${label.toLowerCase()}` : `Load ${pair.title} ${label.toLowerCase()}`}
        accessibilityHint={source ? 'Opens the pair full size' : undefined}
      >
        {body}
      </Pressable>
    </View>
  );
}

/** Full screen: one side at a time, at the same spot, so a change shows as you flip. */
function ProofCompare({
  chatId,
  pair,
  side,
  onSide,
  onClose,
  onRequest,
}: {
  chatId: string;
  pair: PhoneProofPair;
  side: PhoneProofSide;
  onSide: (side: PhoneProofSide) => void;
  onClose: () => void;
  onRequest: (path: string, chatId: string) => void;
}) {
  const { url } = useProofImage(chatId, pair[side], true, onRequest);
  const source = useMemo(() => (url ? { uri: url } : null), [url]);
  const other: PhoneProofSide = side === 'before' ? 'after' : 'before';
  const canFlip = Boolean(pair[other]);
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.scrim}>
        <View style={styles.compareHead}>
          <Text style={styles.compareTitle} numberOfLines={1}>
            {pair.title}
          </Text>
          <Pressable onPress={onClose} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close">
            <Text style={shared.link}>Done</Text>
          </Pressable>
        </View>
        <View style={styles.segment} accessibilityRole="tablist">
          {PROOF_SIDES.map(([label, key]) => (
            <Pressable
              key={key}
              style={[styles.segmentItem, side === key && styles.segmentOn]}
              disabled={!pair[key]}
              onPress={() => onSide(key)}
              accessibilityRole="tab"
              accessibilityState={{ selected: side === key, disabled: !pair[key] }}
            >
              <Text style={[styles.segmentText, side === key && styles.segmentTextOn, !pair[key] && styles.segmentTextOff]}>
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
        <Pressable
          style={styles.compareBody}
          onPress={() => (canFlip ? onSide(other) : undefined)}
          accessibilityLabel={canFlip ? `Show ${other}` : undefined}
        >
          {source ? (
            <Image source={source} style={styles.compareImage} resizeMode="contain" />
          ) : (
            <Text style={styles.shotNote}>{pair[side] ? (url === null ? 'Could not be shown' : 'Loading…') : 'Not captured'}</Text>
          )}
        </Pressable>
        {canFlip ? <Text style={styles.compareHint}>Tap the image to flip to {other}</Text> : null}
      </View>
    </Modal>
  );
}

/**
 * Proof tab: the workspace's before/after captures, newest first, with Approve and Send back.
 * Approve and Send back are prompts to this chat (wording from the Mac), so the agent picks them up.
 */
export function PhoneProofPane({
  proof,
  onRequestImage,
  onAnswer,
}: {
  proof: PhoneProof | null;
  onRequestImage: (path: string, chatId: string) => void;
  /** Sends a prompt to the proof's chat. */
  onAnswer: (chatId: string, text: string) => void;
}) {
  const [comparing, setComparing] = useState<{ pair: PhoneProofPair; side: PhoneProofSide } | null>(null);
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState('');
  const [sent, setSent] = useState<'approved' | 'sent-back' | null>(null);
  const chatId = proof?.chatId ?? '';
  useEffect(() => {
    setComparing(null);
    setLoaded(new Set());
    setWriting(false);
    setNote('');
    setSent(null);
  }, [chatId]);

  if (!proof || (proof.loading && proof.pairs.length === 0)) {
    return <Text style={styles.note}>Loading…</Text>;
  }
  if (proof.note) return <Text style={styles.note}>{proof.note}</Text>;
  if (proof.pairs.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyTitle}>No before and after captures yet</Text>
        <Text style={styles.emptyBody}>
          On a UI change, the agent captures the app window before it edits and after the change runs. Each pair shows
          here for you to approve or send back.
        </Text>
      </View>
    );
  }

  const sendBack = proofSendBackText(proof.sendBackLead, note);
  return (
    <View style={styles.fill}>
      <ScrollView style={styles.fill} contentContainerStyle={styles.list}>
        {proof.pairs.map((pair, index) => {
          const id = pair.before ?? pair.after ?? pair.label;
          const load = index < AUTOLOAD_PAIRS || loaded.has(id);
          const age = proofAge(pair.at);
          return (
            <View key={id} style={styles.pair}>
              <View style={styles.pairHead}>
                <Text style={styles.pairTitle} numberOfLines={1}>
                  {pair.title}
                </Text>
                {age ? <Text style={styles.pairAge}>{age}</Text> : null}
              </View>
              <View style={styles.grid}>
                {PROOF_SIDES.map(([label, side]) => (
                  <ProofShot
                    key={side}
                    chatId={proof.chatId}
                    pair={pair}
                    side={side}
                    label={label}
                    load={load}
                    onRequest={onRequestImage}
                    onOpen={() => setComparing({ pair, side })}
                    onLoad={() => setLoaded((prev) => new Set(prev).add(id))}
                  />
                ))}
              </View>
            </View>
          );
        })}
      </ScrollView>
      <View style={styles.bar}>
        {sent ? (
          <Text style={styles.sent}>{sent === 'approved' ? 'Approved. Sent to the chat.' : 'Sent back to the chat.'}</Text>
        ) : writing ? (
          <>
            <TextInput
              style={[shared.input, styles.noteInput]}
              value={note}
              onChangeText={setNote}
              placeholder="What should change?"
              placeholderTextColor={palette.muted}
              multiline
              autoFocus
              accessibilityLabel="Send back note"
            />
            <View style={shared.decisionRow}>
              <Pressable
                style={shared.decision}
                onPress={() => {
                  setWriting(false);
                  setNote('');
                }}
                accessibilityRole="button"
              >
                <Text style={[shared.optionLabel, shared.decisionDenyText]}>Cancel</Text>
              </Pressable>
              <Pressable
                style={[shared.decision, shared.decisionAllow, !sendBack && styles.off]}
                disabled={!sendBack}
                onPress={() => {
                  onAnswer(proof.chatId, sendBack);
                  setSent('sent-back');
                  setWriting(false);
                  setNote('');
                }}
                accessibilityRole="button"
                accessibilityLabel="Send back"
                accessibilityState={{ disabled: !sendBack }}
              >
                <Text style={[shared.optionLabel, shared.decisionAllowLabel]}>Send back</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <View style={shared.decisionRow}>
            <Pressable style={shared.decision} onPress={() => setWriting(true)} accessibilityRole="button" accessibilityLabel="Send back with a note">
              <Text style={[shared.optionLabel, shared.decisionDenyText]}>Send back</Text>
            </Pressable>
            <Pressable
              style={[shared.decision, shared.decisionAllow]}
              onPress={() => {
                onAnswer(proof.chatId, proof.approveText);
                setSent('approved');
              }}
              accessibilityRole="button"
              accessibilityLabel="Approve the UI change"
            >
              <Text style={[shared.optionLabel, shared.decisionAllowLabel]}>Approve</Text>
            </Pressable>
          </View>
        )}
      </View>
      {comparing ? (
        <ProofCompare
          chatId={proof.chatId}
          pair={comparing.pair}
          side={comparing.side}
          onSide={(side) => setComparing({ pair: comparing.pair, side })}
          onClose={() => setComparing(null)}
          onRequest={onRequestImage}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  list: { paddingVertical: 8 },
  note: { color: palette.muted, fontSize: 14, paddingHorizontal: 16, paddingVertical: 12 },
  empty: { paddingHorizontal: 16, paddingVertical: 20, gap: 6 },
  emptyTitle: { color: palette.text, fontSize: 15, fontWeight: '600' },
  emptyBody: { color: palette.muted, fontSize: 13, lineHeight: 19 },
  pair: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: palette.border,
    gap: 8,
  },
  pairHead: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  pairTitle: { flex: 1, color: palette.text, fontSize: 15, fontWeight: '600' },
  pairAge: { color: palette.muted, fontSize: 12 },
  grid: { flexDirection: 'row', gap: 8 },
  shot: { flex: 1, gap: 4 },
  side: { color: palette.muted, fontSize: 11, fontWeight: '600', letterSpacing: 0.4, textTransform: 'uppercase' },
  shotFrame: {
    height: 180,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.elevated,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shotFrameEmpty: { borderStyle: 'dashed', backgroundColor: palette.bg },
  shotImage: { width: '100%', height: '100%' },
  shotNote: { color: palette.muted, fontSize: 12, textAlign: 'center', paddingHorizontal: 8 },
  shotLoad: { color: palette.accent, fontWeight: '600' },
  pressed: { opacity: 0.7 },
  bar: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: palette.border,
    backgroundColor: palette.bg,
  },
  noteInput: { minHeight: 72, maxHeight: 160, textAlignVertical: 'top' },
  off: { opacity: 0.5 },
  sent: { color: palette.secondary, fontSize: 14, textAlign: 'center', paddingVertical: 12 },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', paddingTop: 56, paddingBottom: 32, paddingHorizontal: 12, gap: 12 },
  compareHead: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4 },
  compareTitle: { flex: 1, color: palette.text, fontSize: 16, fontWeight: '600' },
  segment: {
    flexDirection: 'row',
    alignSelf: 'center',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.elevated,
    padding: 2,
  },
  segmentItem: { paddingHorizontal: 18, paddingVertical: 6, borderRadius: 6 },
  segmentOn: { backgroundColor: palette.accentDim },
  segmentText: { color: palette.muted, fontSize: 13, fontWeight: '600' },
  segmentTextOn: { color: palette.text },
  segmentTextOff: { opacity: 0.4 },
  compareBody: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  compareImage: { width: '100%', height: '100%' },
  compareHint: { color: palette.muted, fontSize: 12, textAlign: 'center' },
});
