/** The phone's confirm sheet for a link or chat message an MCP app card asks for. */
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
  return (
    <Modal visible transparent animationType="fade" onRequestClose={cancel}>
      <View style={sheet.backdrop} onTouchStart={wait}>
        <View style={sheet.card}>
          <Text style={sheet.title}>{link ? 'Open this link?' : 'Send this message?'}</Text>
          <Text style={sheet.from} numberOfLines={3}>
            {ask.from} {link ? 'wants to open a link.' : 'wants to send this to the chat, as you.'}
          </Text>
          {link ? (
            <Text style={sheet.host} numberOfLines={3}>
              Goes to <Text style={sheet.strong}>{plain(link.host)}</Text>
            </Text>
          ) : null}
          <ScrollView style={sheet.box} persistentScrollbar>
            <Text style={link ? sheet.url : sheet.message} selectable>
              {ask.kind === 'message' ? (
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
          {ask.kind === 'message' && ask.text.length > 200 ? (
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
              <Text style={sheet.strong}>{link ? 'Open' : 'Send'}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const sheet = StyleSheet.create({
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
