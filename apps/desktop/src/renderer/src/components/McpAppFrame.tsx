import { useEffect, useRef, useState } from 'react';
import type { AgentKind, MessagePart } from '@sideboard-ai/core';
import { resolvedTheme, useResolvedTheme } from '../lib/app-theme';
import { cardWasClicked, dropFrameAsk, requestChatMessage, requestExternalLink } from '../lib/frame-confirm';
import { isVisibleMcpAppPart } from '../lib/turn-phases';
import {
  agentTextToCallToolResult,
  CARD_MESSAGE_NOT_SENT,
  frameAsker,
  embeddedMcpUiFromText,
  fitMcpAppHeight,
  guestBridgeEffects,
  hostContextChangedNotification,
  legacyAck,
  legacyResponse,
  mcpUiContentSecurityPolicy,
  mcpUiFrameId,
  resourceTeardownRequest,
  rpcError,
  rpcResult,
  toolInputNotification,
  toolResultNotification,
  type McpUiView,
} from '@sideboard/mcp-ui';

type ToolPart = Extract<MessagePart, { type: 'tool' }>;

function ToolOutputTail({ text, live }: { text: string; live: boolean }) {
  const preRef = useRef<HTMLPreElement>(null);
  const pinToEnd = useRef(true);
  useEffect(() => {
    const el = preRef.current;
    if (!el || !pinToEnd.current) return;
    el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={preRef}
      className={`turn-tool-tail${live ? ' live' : ''}`}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinToEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
      }}
    >
      {text.length <= 12000 ? text : `…${text.slice(-12000)}`}
    </pre>
  );
}

export function ToolRowFooter({
  showTail,
  result,
  agent,
  part,
  threadId,
}: {
  showTail: boolean;
  result?: string;
  agent?: AgentKind;
  part: ToolPart;
  threadId?: string;
}) {
  const app = isVisibleMcpAppPart(part, agent);
  if (!showTail && !app) return null;
  return (
    <>
      {showTail && result ? <ToolOutputTail text={result} live /> : null}
      {app ? (
        <McpAppFrame
          toolCallId={part.id}
          toolName={part.name}
          input={part.input}
          result={part.result}
          isError={part.status === 'error'}
          threadId={threadId}
        />
      ) : null}
    </>
  );
}

const PREVIEW_CLEAR_MS = 250;
/**
 * `.mcp-app-frame`'s top + bottom border (1px each). The app reports its
 * content height, and the frame is `border-box`, so the iframe adds the border
 * on top. Without it the guest page is 2px taller than its viewport, scrolls by
 * those 2px, and Chromium latches every wheel gesture over the card to it —
 * the chat behind never scrolls.
 */
const FRAME_BORDER_Y = 2;
const pendingPreviewClears = new Map<string, ReturnType<typeof window.setTimeout>>();

function cancelPreviewClear(frameId: string) {
  const timer = pendingPreviewClears.get(frameId);
  if (timer == null) return;
  window.clearTimeout(timer);
  pendingPreviewClears.delete(frameId);
}

function schedulePreviewClear(frameId: string) {
  cancelPreviewClear(frameId);
  pendingPreviewClears.set(
    frameId,
    window.setTimeout(() => {
      pendingPreviewClears.delete(frameId);
      void window.sideboard.clearMcpUiPreview(frameId);
    }, PREVIEW_CLEAR_MS),
  );
}

type Props = {
  toolCallId: string;
  toolName: string;
  input?: Record<string, unknown>;
  result?: string;
  isError: boolean;
  threadId?: string;
};

export function McpAppFrame({ toolCallId, toolName, input, result, isError, threadId }: Props) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [height, setHeight] = useState(280);
  const [notSent, setNotSent] = useState(false);
  const viewRef = useRef<McpUiView | null>(null);

  const resultRef = useRef(result);
  resultRef.current = result;

  useEffect(() => {
    const frameId = mcpUiFrameId(toolCallId);
    cancelPreviewClear(frameId);
    let cancelled = false;
    void loadView(toolName, resultRef.current, threadId)
      .then(async (view) => {
        if (cancelled || !view) return;
        viewRef.current = view;
        const published = await window.sideboard.publishMcpUiPreview(frameId, view.html, view.csp);
        if (!cancelled) setUrl(published.url);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      iframeRef.current?.contentWindow?.postMessage(
        resourceTeardownRequest(`td-${frameId}`, 'unmount'),
        '*',
      );
      schedulePreviewClear(frameId);
    };
  }, [toolCallId, toolName, threadId]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || !url) return;
    let ready = false;
    const post = (message: Record<string, unknown>) => {
      iframe.contentWindow?.postMessage(message, '*');
    };
    // A card may ask with no click, so the person confirms every link and message.
    const openLink = (url: string) => requestExternalLink(url, frameAsker('app card', iframe.title), iframe);
    // A message can drive an agent, so it also needs a click in the card.
    const sendChat = (text: string, event: MessageEvent) =>
      threadId && cardWasClicked(event, iframe)
        ? requestChatMessage(text, frameAsker('app card', iframe.title), iframe, (shown) =>
            window.sideboard.sendMcpAppMessage(threadId, shown).then(
              () => setNotSent(false),
              (err: unknown) => {
                setNotSent(true);
                throw err;
              },
            ),
          )
        : Promise.resolve(false);
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const effects = guestBridgeEffects(event.data, hostContext(iframe));
      for (const effect of effects) {
        if (effect.type === 'reply') post(effect.message);
        else if (effect.type === 'ready' && !ready) {
          ready = true;
          post(toolInputNotification(input));
          post(toolResultNotification(agentTextToCallToolResult(result, isError)));
        } else if (effect.type === 'resize' && effect.height != null) {
          const reported = effect.height;
          setHeight((current) => fitMcpAppHeight(reported, window.innerHeight, current));
        } else if (effect.type === 'open-link') {
          void openLink(effect.url).then((opened) =>
            post(opened ? rpcResult(effect.id, {}) : rpcError(effect.id, 'Link opening denied')),
          );
        } else if (effect.type === 'chat') {
          void sendChat(effect.text, event).then((sent) =>
            post(sent ? rpcResult(effect.id, {}) : rpcError(effect.id, 'Message sending denied')),
          );
        } else if (effect.type === 'update-context') {
          if (!threadId) {
            post(rpcError(effect.id, 'Context update denied'));
            continue;
          }
          void window.sideboard.mcpUiUpdateModelContext(threadId, effect.text).then(
            () => post(rpcResult(effect.id, {})),
            () => post(rpcError(effect.id, 'Context update denied')),
          );
        } else if (effect.type === 'call-tool' || effect.type === 'read-resource') {
          const server = viewRef.current?.server;
          if (!server) {
            post(rpcError(effect.id, 'MCP server is not connected'));
            continue;
          }
          const pending =
            effect.type === 'call-tool'
              ? window.sideboard.mcpUiCallTool(server, effect.name, effect.args, threadId)
              : window.sideboard.mcpUiReadResource(server, effect.uri, threadId);
          void pending.then(
            (value) => post(rpcResult(effect.id, value)),
            (err) => post(rpcError(effect.id, err instanceof Error ? err.message : 'Request failed')),
          );
        } else if (effect.type === 'legacy-call-tool') {
          if (effect.messageId) post(legacyAck(effect.messageId));
          const server = viewRef.current?.server;
          if (!server) {
            if (effect.messageId) post(legacyResponse(effect.messageId, undefined, { message: 'MCP server is not connected' }));
            continue;
          }
          void window.sideboard.mcpUiCallTool(server, effect.name, effect.args, threadId).then(
            (value) => {
              if (effect.messageId) post(legacyResponse(effect.messageId, value));
            },
            (err) => {
              if (effect.messageId) {
                post(legacyResponse(effect.messageId, undefined, { message: err instanceof Error ? err.message : 'Request failed' }));
              }
            },
          );
        } else if (effect.type === 'legacy-chat') {
          void sendChat(effect.text, event);
        } else if (effect.type === 'legacy-link') {
          void openLink(effect.url);
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [url, input, result, isError, threadId]);

  // A question this card asked goes with it: its Send must not reach a chat later.
  useEffect(() => {
    const iframe = iframeRef.current;
    return iframe ? () => dropFrameAsk(iframe) : undefined;
  }, [url, toolCallId, threadId]);

  // A running app hears Light / Dark flips (MCP Apps host-context-changed).
  const theme = useResolvedTheme();
  const sentThemeRef = useRef(theme);
  useEffect(() => {
    if (sentThemeRef.current === theme) return;
    sentThemeRef.current = theme;
    const iframe = iframeRef.current;
    if (!iframe) return;
    const { theme: next, styles } = hostContext(iframe);
    iframe.contentWindow?.postMessage(hostContextChangedNotification({ theme: next, styles }), '*');
  }, [theme]);

  if (!url) return null;
  return (
    <>
      <iframe
        ref={iframeRef}
        className="mcp-app-frame"
        title={toolName}
        sandbox="allow-scripts allow-forms allow-same-origin"
        style={{ height: height + FRAME_BORDER_Y }}
        src={url}
      />
      {notSent ? (
        <div className="mcp-app-not-sent" role="status">
          {CARD_MESSAGE_NOT_SENT}
        </div>
      ) : null}
    </>
  );
}

async function loadView(
  toolName: string,
  result: string | undefined,
  threadId?: string,
): Promise<McpUiView | null> {
  const remote = await window.sideboard.mcpUiLookup(toolName, threadId);
  if (remote) return remote;
  const embedded = embeddedMcpUiFromText(result);
  if (!embedded) return null;
  return {
    server: '',
    tool: toolName,
    uri: embedded.uri,
    mimeType: embedded.mimeType,
    html: embedded.html,
    csp: mcpUiContentSecurityPolicy(embedded.csp),
  };
}

function hostContext(iframe: HTMLIFrameElement): Record<string, unknown> {
  const style = getComputedStyle(document.documentElement);
  return {
    // Settings → Appearance → Theme, as resolved (System follows macOS).
    theme: resolvedTheme(),
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    platform: 'desktop',
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // No maxHeight: the card takes its full height and the chat scrolls it
    // (`fitMcpAppHeight`). A cap made a tall card scroll inside itself.
    containerDimensions: { maxWidth: Math.max(320, Math.round(iframe.clientWidth || 640)) },
    styles: {
      variables: {
        '--color-background-primary': style.getPropertyValue('--bg').trim() || undefined,
        '--color-background-secondary': style.getPropertyValue('--bg-elevated').trim() || undefined,
        '--color-text-primary': style.getPropertyValue('--text').trim() || undefined,
        '--color-text-secondary': style.getPropertyValue('--muted').trim() || undefined,
        '--color-border-primary': style.getPropertyValue('--border').trim() || undefined,
      },
    },
  };
}
