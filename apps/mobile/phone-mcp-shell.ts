export type PhoneMcpView = {
  server: string;
  tool: string;
  html: string;
  csp: string;
  input: Record<string, unknown>;
  resultText: string;
  isError: boolean;
};

/**
 * The WebView's `baseUrl` for the shell. With none, react-native-webview loads
 * the shell as `about:blank`, which WebKit does not treat as a secure context,
 * so neither is the card's iframe: `crypto.randomUUID` is undefined there.
 * Scholar's quiz player calls it as it mounts, so the quiz threw and left an
 * empty card under its top bar (flashcards never call it). An `https` base
 * makes the shell and the sandboxed card secure contexts, like the desktop
 * renderer. The shell is inline. A card's relative URLs resolve against this
 * base and fail (subject to the card's own CSP); nothing is served here.
 */
export const PHONE_MCP_SHELL_BASE_URL = 'https://localhost/';

/** The WebView `source` for a shell page. Always carries the https base. */
export function phoneMcpShellSource(html: string): { html: string; baseUrl: string } {
  return { html, baseUrl: PHONE_MCP_SHELL_BASE_URL };
}

/**
 * The WebView's navigation check: the shell page, and the card's own inline
 * document, load. Nothing else does, in any frame.
 */
export function phoneMcpShellMayLoad(url: string): boolean {
  return url === PHONE_MCP_SHELL_BASE_URL || url === 'about:srcdoc' || url === 'about:blank';
}

/**
 * JSON for a value inlined in the shell's `<script>`. The card's own HTML
 * carries `</script>` (Scholar's bundle has three); left raw, the first one
 * ends the shell script, the iframe never gets its `srcdoc`, and the card is
 * an empty box. `\u003c` keeps every `<` inside the string literal (in JSON
 * a `<` only ever appears inside a string, so this cannot change the value).
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * The WebView page: a sandboxed iframe for the card plus the MCP Apps bridge.
 * A card's own frame can reach React Native's message handler, so the app only
 * hears messages carrying `key`, which the sandbox cannot read from this page.
 * `containerDimensions` sets no `maxHeight`, so the card lays out at its full
 * height and the chat scrolls it, as Claude's phone app does. A height cap made
 * a tall card (Scholar's plan) scroll inside itself.
 *
 * `frame-src 'none'` is the engine's own refusal to load another page in the
 * card's frame, or a frame inside it. Android's WebView allows a load when the
 * app has not answered `phoneMcpShellMayLoad` in 250 ms, so that check alone
 * would not hold.
 */
export function phoneMcpShellHtml(view: PhoneMcpView, key: string): string {
  const csp = view.csp.replace(/"/g, '');
  // What the card's frame says after a real tap. Only the shell and the script
  // below know it: the script takes itself out of the document before any of the
  // card runs.
  const tap = `sb-tap:${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  // A script cannot make an event with `isTrusted`.
  const tapScript = `<script>(function(){var up=window.parent;document.currentScript.remove();addEventListener('click',function(e){if(e.isTrusted)up.postMessage('${tap}','*')},true)})();</script>`;
  // The shell writes the head: the policy first, so all else comes after it, then
  // the tap script, so nothing of the card's can get at what it holds, then the
  // card. The parser folds the card's own doctype, `<html>` and `<head>` tags into
  // these, and its head content stays in the head. A leading byte order mark
  // would end the head early, so it goes.
  const appHtml = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}">${tapScript}${view.html.replace(/^\uFEFF/, '')}`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="frame-src 'none'"></head>
<body style="margin:0;background:#121212">
<iframe id="app" sandbox="allow-scripts allow-forms" style="border:0;width:100%;height:100vh"></iframe>
<script>
const KEY = ${scriptJson(key)};
const APP_HTML = ${scriptJson(appHtml)};
const INPUT = ${scriptJson(view.input ?? {})};
const RESULT_TEXT = ${scriptJson(view.resultText ?? '')};
const IS_ERROR = ${view.isError ? 'true' : 'false'};
const frame = document.getElementById('app');
frame.srcdoc = APP_HTML;
function post(msg) { if (frame.contentWindow) frame.contentWindow.postMessage(msg, '*'); }
function reply(id, result, error) {
  post(error ? { jsonrpc: '2.0', id: id, error: { code: -32000, message: String(error) } }
    : { jsonrpc: '2.0', id: id, result: result === undefined ? {} : result });
}
function send(payload) {
  if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(Object.assign({}, payload, { key: KEY })));
}
const TAP = ${scriptJson(tap)};
let tappedAt = 0;
// One message for each tap. \`navigator.userActivation\` will not do: on iOS the
// app's own replies arrive as scripts, which WebKit counts as a gesture.
function tapped() {
  var fresh = Date.now() - tappedAt < 5000;
  tappedAt = 0;
  return fresh;
}
let ready = false;
window.addEventListener('message', function (event) {
  if (event.source !== frame.contentWindow) {
    if (typeof event.data === 'string') fromHost(event.data);
    return;
  }
  if (event.data === TAP) { tappedAt = Date.now(); return; }
  const msg = event.data || {};
  const id = msg.id;
  const params = msg.params || {};
  if (msg.jsonrpc === '2.0' && msg.method === 'ui/initialize' && id != null) {
    reply(id, {
      protocolVersion: '2026-01-26',
      hostInfo: { name: 'sideboard-phone', version: '1.0.0' },
      hostCapabilities: { openLinks: {}, serverTools: {}, serverResources: {} },
      hostContext: { theme: 'dark', displayMode: 'inline', platform: 'mobile', containerDimensions: { maxWidth: window.innerWidth || 390 } }
    });
    return;
  }
  if (msg.method === 'ui/notifications/initialized' && !ready) {
    ready = true;
    var structured;
    try {
      var parsed = JSON.parse(RESULT_TEXT);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) structured = parsed;
    } catch (e) {}
    post({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: INPUT } });
    post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: Object.assign(
      { content: [{ type: 'text', text: RESULT_TEXT }] },
      structured ? { structuredContent: structured } : {},
      IS_ERROR ? { isError: true } : {}
    ) });
    return;
  }
  if (msg.method === 'ui/notifications/size-changed') { send({ kind: 'height', height: params.height }); return; }
  if (msg.method === 'tools/call' && id != null) { send({ kind: 'call', id: id, name: params.name, args: params.arguments || {} }); return; }
  if (msg.method === 'resources/read' && id != null) { send({ kind: 'read', id: id, uri: params.uri }); return; }
  if (msg.method === 'ui/open-link' && id != null) { send({ kind: 'link', id: id, url: params.url }); return; }
  if (msg.method === 'ui/request-display-mode' && id != null) { reply(id, { mode: 'inline' }); return; }
  if (msg.method === 'ui/update-model-context' && id != null) {
    var ctx = [];
    var blocks = Array.isArray(params.content) ? params.content : [];
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && typeof blocks[i].text === 'string' && blocks[i].text.trim()) ctx.push(blocks[i].text.trim());
    }
    if (params.structuredContent && typeof params.structuredContent === 'object') ctx.push(JSON.stringify(params.structuredContent));
    if (!ctx.length) { reply(id, undefined, 'Invalid content format'); return; }
    send({ kind: 'context', id: id, text: 'MCP App context:\\n' + ctx.join('\\n') });
    return;
  }
  if (msg.method === 'ui/message' && id != null) {
    send({ kind: 'chat', id: id, tapped: tapped(), text: (params.content && params.content.text) || params.text || '' });
    return;
  }
  if (msg.method === 'ping' && id != null) { reply(id, {}); return; }
  if (msg.type === 'tool' && msg.payload && msg.payload.toolName) {
    send({ kind: 'legacy-call', messageId: msg.messageId, name: msg.payload.toolName, args: msg.payload.params || {} });
  }
});
function fromHost(raw) {
  var data = raw;
  if (typeof raw === 'string') { try { data = JSON.parse(raw); } catch (e) { return; } }
  if (!data) return;
  if (data.kind === 'teardown') {
    post({ jsonrpc: '2.0', id: data.id, method: 'ui/resource-teardown', params: { reason: data.reason || 'unmount' } });
    return;
  }
  if (data.kind !== 'rpc') return;
  if (data.legacyMessageId) {
    post({ type: 'ui-message-response', messageId: data.legacyMessageId, payload: data.error ? { error: { message: data.error } } : { response: data.result } });
    return;
  }
  reply(data.id, data.result, data.error);
}
document.addEventListener('message', function (e) { fromHost(e.data); });
</script></body></html>`;
}
