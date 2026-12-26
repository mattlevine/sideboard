/** The phone's confirm sheet for what an MCP app card asks for, and its context offer. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  ARM_MS,
  createFrameConfirm,
  externalLinkParts,
  type FrameAsk,
} from '../../packages/core/src/mcp-ui/frame-confirm';
import { palette } from './styles';

export const phoneAsks = createFrameConfirm();

/** Shows the question `source` is asking. When `source` unmounts, the answer is no. */
export function PhoneFrameConfirm({ source }: { source: object }) {
  const ask = useSyncExternalStore(phoneAsks.subscribe, phoneAsks.pending);
  useEffect(() => () => phoneAsks.drop(source), [source]);
  return ask && ask.source === source ? <Sheet key={ask.id} ask={ask} /> : null;
}

/** What the card last offered; `revision` counts its updates. */
export type CardContext = { text: string; revision: number };

/**
 * A card's context waits here. The person presses Review, and only Add on the
 * sheet (`PhoneFrameConfirm` for the same `source`) passes it to `add`.
 */
export function PhoneCardContextOffer({
  source,
  from,
  context,
  add,
}: {
  source: object;
  from: string;
  context: CardContext | null;
  add: (text: string) => Promise<unknown>;
}) {
  const [added, setAdded] = useState(0);
  const [failed, setFailed] = useState(0);
  if (!context) return null;
  const { text, revision } = context;
  if (added === revision) return <Text style={sheet.from}>Context added to the next turn.</Text>;
  const review = () =>
    void phoneAsks.ask({ kind: 'context', text }, from, source, async () => {
      setFailed(0);
      try {
        await add(text);
      } catch (error) {
        setFailed(revision);
        throw error;
      }
      setAdded(revision);
    });
  return (
    <View style={sheet.offer}>
      <Text style={sheet.from}>
        {failed === revision ? 'Couldn’t add it. Try again.' : 'This card has context for the next turn.'}
      </Text>
      <Pressable accessibilityRole="button" style={sheet.button} onPress={review}>
        <Text style={sheet.strong}>Review…</Text>
      </Pressable>
    </View>
  );
}

/** Non-ASCII letters encoded, so one cannot pose as another (this URL parser does no punycode). */
const plain = (text: string) => text.replace(/[^\x20-\x7e]+/g, (run) => encodeURIComponent(run));

/**
 * The accept button is disabled until `ARM_MS` pass with no touch, so a tap
 * already on its way, or one of a rapid series, cannot accept.
 */
function Sheet({ ask }: { ask: FrameAsk }) {
  const [armed, setArmed] = useState(false);
  const live = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wait = () => {
    if (live.current) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      live.current = true;
      setArmed(true);
    }, ARM_MS);
  };
  useEffect(() => {
    wait();
    return () => clearTimeout(timer.current);
  }, []);

  const cancel = () => phoneAsks.answer(ask.id, false);
  const link = ask.kind === 'link' ? externalLinkParts(ask.url) : null;
  const words = {
    link: { title: 'Open this link?', wants: 'wants to open a link.', accept: 'Open' },
    message: { title: 'Send this message?', wants: 'wants to send this to the chat, as you.', accept: 'Send' },
    context: { title: 'Add this context?', wants: 'offers this. The agent reads it with the next turn.', accept: 'Add' },
  }[ask.kind];
  return (
    <Modal visible transparent animationType="fade" onRequestClose={cancel}>
      <View style={sheet.backdrop} onTouchStart={wait}>
        <View style={sheet.card}>
          <Text style={sheet.title}>{words.title}</Text>
          <Text style={sheet.from} numberOfLines={3}>
            {ask.from} {words.wants}
          </Text>
          {link ? (
            <Text style={sheet.host} numberOfLines={3}>
              Goes to <Text style={sheet.strong}>{plain(link.host)}</Text>
            </Text>
          ) : null}
          <ScrollView style={sheet.box} persistentScrollbar>
            <Text style={link ? sheet.url : sheet.message} selectable>
              {ask.kind !== 'link' ? (
                ask.text
              ) : link ? (
                <>
                  {plain(link.before)}
                  <Text style={sheet.strong}>{plain(link.host)}</Text>
                  {plain(link.after)}
                </>
              ) : null}
            </Text>
          </ScrollView>
          {ask.kind !== 'link' && ask.text.length > 200 ? (
            <Text style={sheet.from}>{ask.text.length} characters. Scroll to read all of it.</Text>
          ) : null}
          <View style={sheet.row}>
            <Pressable accessibilityRole="button" style={sheet.button} onPress={cancel}>
              <Text style={sheet.strong}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: !armed }}
              disabled={!armed}
              style={[sheet.button, sheet.primary, armed ? null : sheet.off]}
              onPress={() => phoneAsks.answer(ask.id, true)}
            >
              <Text style={sheet.strong}>{words.accept}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const sheet = StyleSheet.create({
  offer: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 10 },
  backdrop: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.6)' },
  card: { maxHeight: '86%', backgroundColor: palette.elevated, borderRadius: 14, borderWidth: 1, borderColor: palette.border, padding: 16, gap: 10 },
  title: { color: palette.text, fontSize: 17, fontWeight: '600' },
  from: { color: palette.muted, fontSize: 13 },
  host: { color: palette.text, fontSize: 15 },
  strong: { color: palette.text, fontWeight: '700' },
  box: { flexGrow: 0, maxHeight: 260, borderWidth: 1, borderColor: palette.border, borderRadius: 8, padding: 10 },
  url: { color: palette.muted, fontSize: 14 },
  message: { color: palette.text, fontSize: 14 },
  row: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  button: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 8, borderWidth: 1, borderColor: palette.border },
  primary: { backgroundColor: palette.accentDim, borderColor: palette.accentDim },
  off: { opacity: 0.45 },
});
