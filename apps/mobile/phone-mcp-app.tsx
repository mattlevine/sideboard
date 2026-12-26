import { useEffect, useMemo, useRef, useState } from 'react';
import { Dimensions, Linking, Text, View } from 'react-native';
import WebView from 'react-native-webview';
import {
  askPhoneMcp,
  deliverPhoneMcpWaiter,
  nextPhoneMcpReqId,
  phoneMcpRpcAnswer as rpcAnswer,
} from './phone-mcp-waiters';
import { fitMcpAppHeight } from '../../packages/core/src/mcp-ui/app-height';
import { styles } from './styles';
import { externalLinkHref, frameAsker, shownMessageText } from '../../packages/core/src/mcp-ui/frame-confirm';
import { PhoneFrameConfirm, phoneAsks } from './phone-frame-confirm';
import { phoneMcpShellHtml, phoneMcpShellMayLoad, phoneMcpShellSource, type PhoneMcpView } from './phone-mcp-shell';

export type PhoneMcpAppRef = { id: string; tool: string };

export type PhoneMcpUiControl =
  | { op: 'mcp-ui'; chatId: string; reqId: string; view?: unknown }
  | { op: 'mcp-ui-call'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-read'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-context'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-message'; chatId: string; reqId: string; result?: unknown; error?: string };

type Reply = {
  op?: string;
  reqId?: string;
  view?: PhoneMcpView | null;
  result?: unknown;
  error?: string;
};

export function deliverPhoneMcpUi(control: { op?: string; reqId?: string }): boolean {
  return deliverPhoneMcpWaiter(control);
}

function ask(send: (payload: object) => void, payload: { reqId: string; [key: string]: unknown }): Promise<Reply | null> {
  return askPhoneMcp(send, payload).then((reply) => reply as Reply | null);
}

const TEARDOWN_MS = 250;

export function PhoneMcpApps({
  apps,
  chatId,
  send,
}: {
  apps: PhoneMcpAppRef[];
  chatId: string;
  send: (payload: object) => void;
}) {
  const [held, setHeld] = useState(apps);
  useEffect(() => {
    const live = new Set(apps.map((app) => app.id));
    setHeld((prev) => {
      const next = [...apps];
      for (const app of prev) {
        if (!live.has(app.id) && !next.some((item) => item.id === app.id)) next.push(app);
      }
      return next;
    });
    const timer = setTimeout(() => setHeld(apps), TEARDOWN_MS);
    return () => clearTimeout(timer);
  }, [apps]);
  if (held.length === 0) return null;
  return (
    <View style={styles.mcpBleed}>
      {held.map((app) => (
        <PhoneMcpApp
          key={app.id}
          app={app}
          chatId={chatId}
          send={send}
          tearingDown={!apps.some((item) => item.id === app.id)}
        />
      ))}
    </View>
  );
}

function PhoneMcpApp({
  app,
  chatId,
  send,
  tearingDown,
}: {
  app: PhoneMcpAppRef;
  chatId: string;
  send: (payload: object) => void;
  tearingDown: boolean;
}) {
  const webRef = useRef<WebView>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [height, setHeight] = useState(280);
  const [notice, setNotice] = useState('');
  const serverRef = useRef('');
  // Signs this card's shell messages, and names it to the confirm sheet.
  const [owner] = useState(() => ({ key: Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) }));
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    if (tearingDown) {
      webRef.current?.postMessage(
        JSON.stringify({ kind: 'teardown', id: `td-${app.id}`, reason: 'unmount' }),
      );
      return;
    }
    const reqId = nextPhoneMcpReqId();
    let cancel = false;
    void ask((payload) => sendRef.current(payload), {
      op: 'mcp-ui',
      chatId,
      tool: app.tool,
      callId: app.id,
      reqId,
    }).then((reply) => {
      if (cancel || !reply?.view) return;
      serverRef.current = reply.view.server;
      setHtml(phoneMcpShellHtml(reply.view, owner.key));
    });
    return () => {
      cancel = true;
      webRef.current?.postMessage(
        JSON.stringify({ kind: 'teardown', id: `td-${app.id}`, reason: 'unmount' }),
      );
    };
  }, [app.id, app.tool, chatId, tearingDown, owner]);

  const source = useMemo(() => (html ? phoneMcpShellSource(html) : null), [html]);
  if (!source) return null;
  return (
    <>
      <View style={[styles.mcpCard, { height }]}>
        <WebView
          ref={webRef}
          // '*' so every URL reaches the check below; an unlisted one would be opened for us.
          originWhitelist={['*']}
          onShouldStartLoadWithRequest={({ url }) => phoneMcpShellMayLoad(url)}
          // Android: a new window then goes through the same check.
          setSupportMultipleWindows={false}
          source={source}
          scrollEnabled={false}
          onMessage={(event) => {
            void onPhoneMcpGuest(event.nativeEvent.data, {
              owner,
              tool: app.tool,
              chatId,
              send,
              server: serverRef.current,
              webRef,
              setHeight,
              setNotice,
            });
          }}
        />
        <PhoneFrameConfirm source={owner} />
      </View>
      {notice ? <Text style={styles.hint}>{notice}</Text> : null}
    </>
  );
}

/** A message from a card's shell. Exported for tests. */
export async function onPhoneMcpGuest(
  raw: string,
  ctx: {
    owner: { key: string };
    tool: string;
    chatId: string;
    send: (payload: object) => void;
    server: string;
    webRef: { current: WebView | null };
    setHeight: (next: (current: number) => number) => void;
    /** Why the card's last message did not go, or '' once one has. */
    setNotice: (text: string) => void;
  },
) {
  let msg: {
    kind?: string;
    id?: string | number;
    name?: string;
    args?: Record<string, unknown>;
    uri?: string;
    url?: string;
    text?: string;
    height?: number;
    messageId?: string;
    key?: string;
    tapped?: boolean;
  };
  try {
    msg = JSON.parse(raw) as typeof msg;
  } catch {
    return;
  }
  // Not from the shell: the card's frame posted to the app itself.
  if (msg?.key !== ctx.owner.key) return;
  const post = (body: object) => ctx.webRef.current?.postMessage(JSON.stringify(body));
  const answer = (done: boolean, denied: string) => {
    if (msg.id != null) post(done ? { kind: 'rpc', id: msg.id, result: {} } : { kind: 'rpc', id: msg.id, error: denied });
  };
  if (msg.kind === 'height' && typeof msg.height === 'number') {
    const reported = msg.height;
    ctx.setHeight((current) => fitMcpAppHeight(reported, Dimensions.get('window').height, current));
    return;
  }
  if (msg.kind === 'link') {
    const url = externalLinkHref(msg.url);
    if (!url || !/^https?:/.test(url)) return answer(false, 'Invalid URL');
    const from = frameAsker('app card', ctx.tool);
    const opened = await phoneAsks.ask({ kind: 'link', url }, from, ctx.owner, () => Linking.openURL(url));
    return answer(opened, 'Link opening denied');
  }
  if (msg.kind === 'chat') {
    // A message can drive an agent: it needs a tap in the card, then the person's yes.
    const text = shownMessageText(msg.text);
    if (!text || msg.tapped !== true) return answer(false, 'Message sending denied');
    const from = frameAsker('app card', ctx.tool);
    // Its own op: the Mac records `prompt` as the person's send.
    const sent = await phoneAsks.ask({ kind: 'message', text }, from, ctx.owner, async () => {
      const reqId = nextPhoneMcpReqId();
      const reply = await ask(ctx.send, { op: 'mcp-ui-message', chatId: ctx.chatId, reqId, text });
      const { error } = rpcAnswer(reply);
      ctx.setNotice(error ?? '');
      if (error) throw new Error(error);
    });
    return answer(sent, 'Message sending denied');
  }
  if (msg.kind === 'context' && msg.id != null) {
    const text = msg.text?.trim() ?? '';
    if (!text) {
      post({ kind: 'rpc', id: msg.id, error: 'Invalid content format' });
      return;
    }
    const reqId = nextPhoneMcpReqId();
    const reply = await ask(ctx.send, {
      op: 'mcp-ui-context',
      chatId: ctx.chatId,
      reqId,
      text: text.slice(0, 8000),
    });
    post({ kind: 'rpc', id: msg.id, ...rpcAnswer(reply) });
    return;
  }
  if (!ctx.server) return;
  if (msg.kind === 'call' && msg.name && msg.id != null) {
    const reqId = nextPhoneMcpReqId();
    const reply = await ask(ctx.send, {
      op: 'mcp-ui-call',
      chatId: ctx.chatId,
      reqId,
      server: ctx.server,
      tool: msg.name,
      args: msg.args ?? {},
    });
    post({ kind: 'rpc', id: msg.id, ...rpcAnswer(reply) });
    return;
  }
  if (msg.kind === 'legacy-call' && msg.name) {
    const reqId = nextPhoneMcpReqId();
    const reply = await ask(ctx.send, {
      op: 'mcp-ui-call',
      chatId: ctx.chatId,
      reqId,
      server: ctx.server,
      tool: msg.name,
      args: msg.args ?? {},
    });
    post({ kind: 'rpc', legacyMessageId: msg.messageId, ...rpcAnswer(reply) });
    return;
  }
  if (msg.kind === 'read' && msg.uri && msg.id != null) {
    const reqId = nextPhoneMcpReqId();
    const reply = await ask(ctx.send, {
      op: 'mcp-ui-read',
      chatId: ctx.chatId,
      reqId,
      server: ctx.server,
      uri: msg.uri,
    });
    post({ kind: 'rpc', id: msg.id, ...rpcAnswer(reply) });
  }
}
