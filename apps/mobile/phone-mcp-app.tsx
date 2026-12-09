import { useEffect, useMemo, useRef, useState } from 'react';
import { Dimensions, Linking, View } from 'react-native';
import WebView from 'react-native-webview';
import {
  askPhoneMcp,
  deliverPhoneMcpWaiter,
  nextPhoneMcpReqId,
  phoneMcpRpcAnswer as rpcAnswer,
} from './phone-mcp-waiters';
import { fitMcpAppHeight } from '../../packages/core/src/mcp-ui/app-height';
import { styles } from './styles';
import { phoneMcpShellHtml, phoneMcpShellSource, type PhoneMcpView } from './phone-mcp-shell';

export type PhoneMcpAppRef = { id: string; tool: string };

export type PhoneMcpUiControl =
  | { op: 'mcp-ui'; chatId: string; reqId: string; view?: unknown }
  | { op: 'mcp-ui-call'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-read'; chatId: string; reqId: string; result?: unknown; error?: string }
  | { op: 'mcp-ui-context'; chatId: string; reqId: string; result?: unknown; error?: string };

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
  const serverRef = useRef('');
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
      setHtml(phoneMcpShellHtml(reply.view));
    });
    return () => {
      cancel = true;
      webRef.current?.postMessage(
        JSON.stringify({ kind: 'teardown', id: `td-${app.id}`, reason: 'unmount' }),
      );
    };
  }, [app.id, app.tool, chatId, tearingDown]);

  const source = useMemo(() => (html ? phoneMcpShellSource(html) : null), [html]);
  if (!source) return null;
  return (
    <View style={[styles.mcpCard, { height }]}>
      <WebView
        ref={webRef}
        originWhitelist={['*']}
        source={source}
        scrollEnabled={false}
        onMessage={(event) => {
          void onGuest(event.nativeEvent.data, {
            chatId,
            send,
            server: serverRef.current,
            webRef,
            setHeight,
          });
        }}
      />
    </View>
  );
}

async function onGuest(
  raw: string,
  ctx: {
    chatId: string;
    send: (payload: object) => void;
    server: string;
    webRef: { current: WebView | null };
    setHeight: (next: (current: number) => number) => void;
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
  };
  try {
    msg = JSON.parse(raw) as typeof msg;
  } catch {
    return;
  }
  const post = (body: object) => ctx.webRef.current?.postMessage(JSON.stringify(body));
  if (msg.kind === 'height' && typeof msg.height === 'number') {
    const reported = msg.height;
    ctx.setHeight((current) => fitMcpAppHeight(reported, Dimensions.get('window').height, current));
    return;
  }
  if (msg.kind === 'link' && msg.url && /^https?:\/\//.test(msg.url)) {
    await Linking.openURL(msg.url).catch(() => undefined);
    if (msg.id != null) post({ kind: 'rpc', id: msg.id, result: {} });
    return;
  }
  if (msg.kind === 'chat' && msg.text?.trim()) {
    ctx.send({ op: 'prompt', chatId: ctx.chatId, text: msg.text.trim().slice(0, 8000) });
    if (msg.id != null) post({ kind: 'rpc', id: msg.id, result: {} });
    return;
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
