import { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useMacImage } from './media-cache';
import { PhoneProofVerdict } from './phone-proof-verdict';
import type { PhoneProofTab } from './phone-proof-state';
import {
  PROOF_SIDES,
  proofAge,
  proofApproveText,
  proofGateReason,
  proofSendBackText,
  seenProofPairs,
  type PhoneProofPair,
  type PhoneProofSide,
} from './phone-proof-types';
import { palette, styles as shared } from './styles';

/** Pairs whose images load as soon as the tab opens. Older pairs wait for a tap (each image crosses the relay). */
const AUTOLOAD_PAIRS = 3;
/** How often an open tab re-asks while the Mac's completion check can still change. */
const CHECK_POLL_MS = 15_000;

/** What a frame shows while there is no image to draw. */
function shotStatus(path: string | undefined, url: string | null | undefined, missing: boolean, load: boolean, stalled: boolean): string {
  if (!path) return 'Not captured';
  if (url === null) return missing ? 'No longer on this Mac' : 'Could not be shown';
  if (stalled) return 'Did not arrive. Tap to retry';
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
  onSeen,
}: {
  chatId: string;
  pair: PhoneProofPair;
  side: PhoneProofSide;
  label: string;
  load: boolean;
  onRequest: (path: string, chatId: string) => void;
  onOpen: () => void;
  onLoad: () => void;
  /** The image drew on this phone (counts toward Approve). */
  onSeen: (path: string) => void;
}) {
  const path = pair[side];
  const { url, missing, stalled, retry } = useMacImage(chatId, path, load, (src) => onRequest(src, chatId));
  const source = useMemo(() => (url ? { uri: url } : null), [url]);
  const name = `${pair.title}, ${label.toLowerCase()}`;
  return (
    <View style={styles.shot}>
      <Text style={styles.side}>{label}</Text>
      <Pressable
        style={({ pressed }) => [styles.shotFrame, !path && styles.shotFrameEmpty, pressed && path ? styles.pressed : null]}
        disabled={!path}
        onPress={source ? onOpen : stalled ? retry : onLoad}
        accessibilityRole={source ? 'imagebutton' : 'button'}
        accessibilityLabel={source ? name : `Load ${name}`}
        accessibilityHint={source ? 'Opens the pair full size' : undefined}
      >
        {source ? (
          <Image
            source={source}
            style={styles.shotImage}
            resizeMode="contain"
            accessibilityLabel={name}
            onLoad={() => path && onSeen(path)}
          />
        ) : (
          <Text style={[styles.shotNote, path && url === undefined && (!load || stalled) && styles.shotLoad]}>
            {shotStatus(path, url, missing, load, stalled)}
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
  onSeen,
}: {
  chatId: string;
  pair: PhoneProofPair;
  side: PhoneProofSide;
  onSide: (side: PhoneProofSide) => void;
  onClose: () => void;
  onRequest: (path: string, chatId: string) => void;
  onSeen: (path: string) => void;
}) {
  const { url, missing, stalled, retry } = useMacImage(chatId, pair[side], true, (src) => onRequest(src, chatId));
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
          onPress={() => (stalled ? retry() : canFlip ? onSide(other) : undefined)}
          accessibilityLabel={canFlip ? `Show ${other}` : undefined}
        >
          {source ? (
            <Image
              source={source}
              style={styles.compareImage}
              resizeMode="contain"
              onLoad={() => {
                const path = pair[side];
                if (path) onSeen(path);
              }}
            />
          ) : (
            <Text style={styles.shotNote}>{shotStatus(pair[side], url, missing, true, stalled)}</Text>
          )}
        </Pressable>
        {canFlip ? <Text style={styles.compareHint}>Tap the image to flip to {other}</Text> : null}
      </View>
    </Modal>
  );
}

/**
 * Proof tab: the completion verdict, then the workspace's before/after captures, newest first,
 * with Approve and Send back. Both are prompts to this chat, sent only after a full pair drew
 * here, naming the pairs seen. A verdict left to the person is the exception: Send back carries
 * its misses, so it needs no capture.
 * Render it with `key={proofEvidenceKey(...)}`: another chat or a new capture set starts fresh.
 */
export function PhoneProofPane({
  tab,
  onRequestImage,
  onAnswer,
}: {
  tab: PhoneProofTab;
  onRequestImage: (path: string, chatId: string) => void;
  /** Sends a prompt to the proof's chat. `sendId` asks the Mac to ack it. */
  onAnswer: (chatId: string, text: string, opts: { sendId: string }) => void;
}) {
  const { proof, answer, draftRef } = tab;
  const [comparing, setComparing] = useState<{ pair: PhoneProofPair; side: PhoneProofSide } | null>(null);
  const [loaded, setLoaded] = useState<Set<string>>(() => new Set());
  const [seen, setSeen] = useState<Set<string>>(() => new Set());
  const [draft, setDraftState] = useState(() => draftRef.current);
  const setDraft = (text: string) => {
    draftRef.current = text;
    setDraftState(text);
  };
  const [writing, setWriting] = useState(() => Boolean(draftRef.current));
  const onSeen = (path: string) => setSeen((prev) => (prev.has(path) ? prev : new Set(prev).add(path)));
  const check = proof?.check;
  const pending = check?.status === 'checking' || check?.status === 'sent_back';
  const request = useRef(tab.request);
  request.current = tab.request;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => request.current(), CHECK_POLL_MS);
    return () => clearInterval(timer);
  }, [pending]);

  if (!proof || (proof.loading && proof.pairs.length === 0 && !proof.check)) {
    return <Text style={styles.note}>Loading…</Text>;
  }
  if (proof.note) return <Text style={styles.note}>{proof.note}</Text>;
  if (proof.pairs.length === 0 && !check) {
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

  const chatId = proof.chatId;
  const seenPairs = seenProofPairs(proof.pairs, seen);
  const unmet = check?.sendBack ? check : undefined;
  const hasPairs = proof.pairs.length > 0;
  const gate = hasPairs ? proofGateReason(proof.pairs, seen) : null;
  const gated = Boolean(gate);
  const sending = answer?.status === 'sending';
  const sendBack = proofSendBackText(seenPairs, draft, unmet);
  const sendBackGated = gated && !unmet;
  const sendBackOff = !sendBack || sending || sendBackGated;
  const answerWith = (kind: 'approve' | 'send-back', text: string) => {
    if (!text || (kind === 'approve' ? gated : sendBackGated) || sending) return;
    onAnswer(chatId, text, { sendId: tab.beginAnswer(kind, chatId, text) });
  };

  let bar = null;
  if (answer?.status === 'sent') {
    bar = <Text style={styles.sent}>{answer.kind === 'approve' ? 'Approved. Sent to the chat.' : 'Sent back to the chat.'}</Text>;
  } else if (sending && answer.kind === 'approve') {
    bar = <Text style={styles.sent}>Sending…</Text>;
  } else if (writing) {
    bar = (
      <>
        <TextInput
          style={[shared.input, styles.noteInput, sending && styles.off]}
          value={draft}
          onChangeText={setDraft}
          editable={!sending}
          placeholder={unmet ? 'Add a note (optional)' : 'What should change?'}
          placeholderTextColor={palette.muted}
          multiline
          autoFocus={!sending}
          accessibilityLabel="Send back note"
        />
        <View style={shared.decisionRow}>
          <Pressable
            style={[shared.decision, sending && styles.off]}
            disabled={sending}
            onPress={() => setWriting(false)}
            accessibilityRole="button"
          >
            <Text style={[shared.optionLabel, shared.decisionDenyText]}>Cancel</Text>
          </Pressable>
          <Pressable
            style={[shared.decision, shared.decisionAllow, sendBackOff && styles.off]}
            disabled={sendBackOff}
            onPress={() => answerWith('send-back', sendBack)}
            accessibilityRole="button"
            accessibilityLabel="Send back"
            accessibilityState={{ disabled: sendBackOff, busy: sending }}
          >
            <Text style={[shared.optionLabel, shared.decisionAllowLabel]}>{sending ? 'Sending…' : 'Send back'}</Text>
          </Pressable>
        </View>
      </>
    );
  } else if (hasPairs || unmet) {
    bar = (
      <View style={shared.decisionRow}>
        <Pressable
          style={[shared.decision, sendBackGated && styles.off]}
          disabled={sendBackGated}
          onPress={() => setWriting(true)}
          accessibilityRole="button"
          accessibilityLabel="Send back with a note"
          accessibilityState={{ disabled: sendBackGated }}
        >
          <Text style={[shared.optionLabel, shared.decisionDenyText]}>Send back</Text>
        </Pressable>
        {hasPairs ? (
          <Pressable
            style={[shared.decision, shared.decisionAllow, gated && styles.off]}
            disabled={gated}
            onPress={() => answerWith('approve', proofApproveText(seenPairs))}
            accessibilityRole="button"
            accessibilityLabel="Approve the UI change"
            accessibilityState={{ disabled: gated }}
          >
            <Text style={[shared.optionLabel, shared.decisionAllowLabel]}>Approve</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  return (
    <View style={styles.fill}>
      <ScrollView style={styles.fill} contentContainerStyle={styles.list}>
        {check ? <PhoneProofVerdict check={check} /> : null}
        {hasPairs ? null : <Text style={styles.note}>No before and after captures for this chat.</Text>}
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
                    chatId={chatId}
                    pair={pair}
                    side={side}
                    label={label}
                    load={load}
                    onRequest={onRequestImage}
                    onOpen={() => setComparing({ pair, side })}
                    onLoad={() => setLoaded((prev) => new Set(prev).add(id))}
                    onSeen={onSeen}
                  />
                ))}
              </View>
            </View>
          );
        })}
      </ScrollView>
      {bar ? (
        <View style={styles.bar}>
          {answer?.status === 'failed' ? (
            <Text style={styles.error} accessibilityRole="alert">
              {answer.error}
            </Text>
          ) : null}
          {gate && answer?.status !== 'sent' ? (
            <Text style={styles.reason}>{unmet ? 'Load a pair’s before and after to approve.' : gate}</Text>
          ) : null}
          {bar}
        </View>
      ) : null}
      {comparing ? (
        <ProofCompare
          chatId={chatId}
          pair={comparing.pair}
          side={comparing.side}
          onSide={(side) => setComparing({ pair: comparing.pair, side })}
          onClose={() => setComparing(null)}
          onRequest={onRequestImage}
          onSeen={onSeen}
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
  reason: { color: palette.muted, fontSize: 13, textAlign: 'center' },
  error: { color: palette.err, fontSize: 13, lineHeight: 18 },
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
