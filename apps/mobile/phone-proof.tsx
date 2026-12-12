import { useMemo, useRef, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useMacImage } from './media-cache';
import { macErrorNote, PHONE_OP_UNSUPPORTED } from './phone-pane-types';
import {
  PROOF_SIDES,
  PROOF_UNSUPPORTED,
  proofAge,
  proofFromPhoneReply,
  proofSendBackText,
  type PhoneProof,
  type PhoneProofPair,
  type PhoneProofSide,
} from './phone-proof-types';
import { palette, styles as shared } from './styles';

/** Pairs whose images load as soon as the tab opens. Older pairs wait for a tap (each image crosses the relay). */
const AUTOLOAD_PAIRS = 3;

/**
 * Proof tab state: `request` asks the Mac for the open chat's pairs, `takeControl` takes its reply
 * (or an error for that chat) and returns true when it was for this tab.
 */
export function usePhoneProof(send: (payload: object) => void, chatId: () => string | null) {
  const [proof, setProof] = useState<PhoneProof | null>(null);
  const proofRef = useRef(proof);
  proofRef.current = proof;

  function show(next: PhoneProof) {
    proofRef.current = next;
    setProof(next);
  }

  function request() {
    const id = chatId();
    if (!id) return;
    const previous = proofRef.current;
    // Same chat: keep the pairs on screen while the refresh is in flight.
    show(
      previous?.chatId === id
        ? { ...previous, loading: true, note: undefined }
        : { chatId: id, pairs: [], approveText: '', sendBackLead: '', loading: true },
    );
    send({ op: 'proof', chatId: id });
  }

  function takeControl(control: object): boolean {
    const reply = proofFromPhoneReply(control);
    if (reply) {
      if (reply.chatId === chatId()) show(reply); // a reply for a chat left behind is dropped
      return true;
    }
    const waiting = proofRef.current?.loading ? proofRef.current : null;
    const record = control as { op?: unknown; chatId?: unknown; message?: unknown };
    if (!waiting || record.op !== 'error') return false;
    const raw = typeof record.message === 'string' ? record.message : '';
    // An older Mac answers with no chat id. Any other error for this chat ends the wait.
    const forThis = record.chatId === waiting.chatId || (record.chatId == null && raw === PHONE_OP_UNSUPPORTED);
    if (!forThis) return false;
    show({ ...waiting, loading: false, note: macErrorNote(raw, PROOF_UNSUPPORTED) || 'Proof could not load.' });
    return true;
  }

  return { proof, request, takeControl };
}

/** What a frame shows while there is no image to draw. */
function shotStatus(path: string | undefined, url: string | null | undefined, missing: boolean, load: boolean): string {
  if (!path) return 'Not captured';
  if (url === null) return missing ? 'No longer on this Mac' : 'Could not be shown';
  return load ? 'Loading…' : 'Tap to load';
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
  const request = useMemo(() => (src: string) => onRequest(src, chatId), [onRequest, chatId]);
  const { url, missing } = useMacImage(chatId, path, load, request);
  const source = useMemo(() => (url ? { uri: url } : null), [url]);
  const name = `${pair.title}, ${label.toLowerCase()}`;
  return (
    <View style={styles.shot}>
      <Text style={styles.side}>{label}</Text>
      <Pressable
        style={({ pressed }) => [styles.shotFrame, !path && styles.shotFrameEmpty, pressed && path ? styles.pressed : null]}
        disabled={!path}
        onPress={source ? onOpen : onLoad}
        accessibilityRole={source ? 'imagebutton' : 'button'}
        accessibilityLabel={source ? name : `Load ${name}`}
        accessibilityHint={source ? 'Opens the pair full size' : undefined}
      >
        {source ? (
          <Image source={source} style={styles.shotImage} resizeMode="contain" accessibilityLabel={name} />
        ) : (
          <Text style={[styles.shotNote, path && !load && url === undefined && styles.shotLoad]}>
            {shotStatus(path, url, missing, load)}
          </Text>
        )}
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
  const request = useMemo(() => (src: string) => onRequest(src, chatId), [onRequest, chatId]);
  const { url, missing } = useMacImage(chatId, pair[side], true, request);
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
            <Text style={styles.shotNote}>{shotStatus(pair[side], url, missing, true)}</Text>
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
 * Render it with `key={proof.chatId}` so another chat starts with fresh state.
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
          const id = `${pair.label}:${pair.at}`;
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
