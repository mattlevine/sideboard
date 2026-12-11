/**
 * MCP Apps view side of a Sideboard card, as browser JS source (see
 * card-render.ts for the source rules). Depends on the `SB` renderers.
 *
 * Trust boundaries:
 * - Protocol messages are accepted only from `window.parent` (the host).
 * - The nested artifact frame (model-written HTML/SVG, `sandbox="allow-scripts"`,
 *   opaque origin) may only report its height. Nothing it posts reaches the
 *   host bridge through this card.
 * - The only things a card asks the host for: open an http(s) link or a
 *   sideboard://chat/<id> link (board and fleet Open; the same chat through
 *   https://www.sideboard.build/open/ when refused), go full screen, report
 *   its size, and post a chat message after a click (question card Send
 *   answer; fleet card Ask). It never calls server tools.
 */
export const CARD_BRIDGE_JS = String.raw`
(function () {
  'use strict';
  var KIND = document.documentElement.getAttribute('data-card') || '';
  var root = document.getElementById('root');
  var parentWin = window.parent;
  var nextId = 1;
  var pending = {};
  var hostCtx = {};
  var hostCaps = {};
  var input = null;
  var sent = false;
  var lastHeight = 0;

  function post(msg) {
    if (parentWin && parentWin !== window) parentWin.postMessage(msg, '*');
  }
  function request(method, params) {
    var id = nextId++;
    post({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
    });
  }
  function notify(method, params) {
    post({ jsonrpc: '2.0', method: method, params: params || {} });
  }

  function applyContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    for (var k in ctx) hostCtx[k] = ctx[k];
    if (ctx.theme === 'dark' || ctx.theme === 'light') {
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars && typeof vars === 'object') {
      for (var name in vars) {
        if (/^--[a-z0-9-]+$/i.test(name) && typeof vars[name] === 'string') {
          document.documentElement.style.setProperty(name, vars[name]);
        }
      }
    }
  }

  function canExpand() {
    var modes = hostCtx.availableDisplayModes || [];
    return modes.indexOf('fullscreen') >= 0 && hostCtx.displayMode !== 'fullscreen';
  }

  function reportSize() {
    // The <html> box is the content height; scrollHeight would never let the card shrink.
    var h = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (h === lastHeight) return;
    lastHeight = h;
    notify('ui/notifications/size-changed', {
      width: Math.ceil(document.documentElement.getBoundingClientRect().width),
      height: h
    });
  }

  function fillArtifactFrame() {
    var frame = root.querySelector('[data-artifact-frame]');
    if (!frame || !input) return;
    frame.srcdoc = SB.artifactDoc(String(input.type || 'html'), input.content);
  }

  function render() {
    if (!root || !input) return;
    if (KIND === 'artifact') {
      root.innerHTML = SB.artifact(input, canExpand());
      fillArtifactFrame();
    } else if (KIND === 'question') {
      if (!sent) root.innerHTML = SB.question(input);
    }
    reportSize();
  }

  function resultText(result) {
    var blocks = (result && result.content) || [];
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && blocks[i].type === 'text') return String(blocks[i].text || '');
    }
    return '';
  }

  function onResult(result) {
    if (!root) return;
    if (result && result.isError) {
      root.insertAdjacentHTML('beforeend', SB.errorNote(resultText(result) || 'The tool failed.'));
      reportSize();
      return;
    }
    if (KIND === 'board' || KIND === 'fleet') {
      var text = resultText(result);
      var data = null;
      try { data = JSON.parse(text); } catch (e) { data = null; }
      if (KIND === 'board') {
        root.innerHTML = data && data.columns
          ? SB.board(data)
          : SB.errorNote('This board is too large to draw here. The text result has it.');
      } else {
        root.innerHTML = data && data.fleet
          ? SB.fleet(data)
          : SB.errorNote('This fleet is too large to draw here. The text result has it.');
      }
      reportSize();
    }
  }

  function picks() {
    var out = [];
    var boxes = root.querySelectorAll('input[data-q]');
    for (var i = 0; i < boxes.length; i++) {
      var b = boxes[i];
      if (!b.checked) continue;
      var qi = Number(b.getAttribute('data-q'));
      var label = b.value;
      if (b.getAttribute('data-other')) {
        var t = root.querySelector('[data-other-text="' + qi + '"]');
        label = t ? t.value : '';
      }
      (out[qi] = out[qi] || []).push(label);
    }
    return out;
  }

  function syncSend() {
    var btn = root.querySelector('[data-act="send"]');
    if (btn) btn.disabled = sent || !SB.answerText(input, picks());
  }

  function setStatus(text, isError) {
    var el = root.querySelector('[data-status]');
    if (!el) return;
    el.textContent = text;
    el.className = 'status' + (isError ? ' error' : '');
    reportSize();
  }

  function sendAnswer() {
    var text = SB.answerText(input, picks());
    if (!text || sent) return;
    sent = true;
    syncSend();
    var inputs = root.querySelectorAll('input');
    for (var i = 0; i < inputs.length; i++) inputs[i].disabled = true;
    function failed() {
      sent = false;
      for (var j = 0; j < inputs.length; j++) inputs[j].disabled = false;
      syncSend();
      setStatus('This app could not send it. Type your answer in the chat.', true);
    }
    // ext-apps SDK shape (content blocks array); hosts validate against it.
    request('ui/message', { role: 'user', content: [{ type: 'text', text: text }] }).then(function (r) {
      if (r && r.isError) failed();
      else setStatus('Sent', false);
    }, failed);
  }

  /**
   * Board / fleet row Open: ask the host to open sideboard://chat/<id>, which
   * macOS hands to Sideboard. Claude desktop opens only https links, so a
   * refusal is followed by the https page that opens the same chat. If that is
   * refused too, say so on the button and leave it clickable: the person may
   * only have dismissed the host's "open link?" prompt.
   */
  function openChat(btn) {
    var url = btn.getAttribute('data-chat-link') || '';
    if (!SB.isChatLink(url) || btn.disabled) return;
    btn.disabled = true;
    function opened() {
      btn.disabled = false;
      btn.textContent = 'Open';
    }
    function refused() {
      btn.disabled = false;
      btn.textContent = 'Can’t open';
      btn.title = 'This app did not open the link. Try again, or open Sideboard and find the chat there.';
    }
    function ask(link, onRefused) {
      request('ui/open-link', { url: link }).then(function (r) {
        if (r && r.isError) onRefused();
        else opened();
      }, onRefused);
    }
    ask(url, function () { ask(SB.chatWebLink(url), refused); });
  }

  /** Fleet row Ask: one click posts a question about that chat into this chat. Nothing else changes. */
  function askAbout(btn) {
    var text = btn.getAttribute('data-ask') || '';
    if (!text || btn.disabled) return;
    btn.disabled = true;
    request('ui/message', { role: 'user', content: [{ type: 'text', text: text }] }).then(function (r) {
      btn.textContent = r && r.isError ? 'Not sent' : 'Asked';
    }, function () {
      btn.disabled = false;
      btn.textContent = 'Not sent';
    });
  }

  if (root) {
    root.addEventListener('click', function (ev) {
      var el = ev.target;
      while (el && el !== root && !(el.getAttribute && (el.getAttribute('data-href') || el.getAttribute('data-act')))) {
        el = el.parentNode;
      }
      if (!el || el === root) return;
      var href = el.getAttribute('data-href');
      if (href) {
        ev.preventDefault();
        if (SB.isHttpUrl(href)) request('ui/open-link', { url: href }).catch(function () {});
        return;
      }
      var act = el.getAttribute('data-act');
      if (act === 'send') sendAnswer();
      if (act === 'ask') askAbout(el);
      if (act === 'open') openChat(el);
      if (act === 'expand') {
        request('ui/request-display-mode', { mode: 'fullscreen' }).then(function (r) {
          if (r && r.mode) applyContext({ displayMode: r.mode });
          render();
        }, function () {});
      }
    });
    root.addEventListener('input', function (ev) {
      var t = ev.target;
      if (t && t.getAttribute && t.getAttribute('data-other-text') != null) {
        var qi = t.getAttribute('data-other-text');
        var box = root.querySelector('input[data-other][data-q="' + qi + '"]');
        if (box && t.value.trim()) box.checked = true;
      }
      syncSend();
    });
    root.addEventListener('change', syncSend);
  }

  window.addEventListener('message', function (ev) {
    var frame = root && root.querySelector('[data-artifact-frame]');
    if (frame && ev.source === frame.contentWindow) {
      var h = ev.data && ev.data.sbArtifactHeight;
      if (typeof h === 'number' && isFinite(h)) {
        frame.style.height = Math.max(80, Math.min(1600, Math.ceil(h))) + 'px';
        reportSize();
      }
      return;
    }
    if (ev.source !== parentWin) return;
    var msg = ev.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id != null && !msg.method && pending[msg.id]) {
      var p = pending[msg.id];
      delete pending[msg.id];
      if (msg.error) p.reject(msg.error);
      else p.resolve(msg.result);
      return;
    }
    var params = msg.params || {};
    if (msg.method === 'ui/notifications/tool-input') {
      input = params.arguments || {};
      render();
    } else if (msg.method === 'ui/notifications/tool-input-partial') {
      if (!input && KIND === 'artifact' && root && params.arguments && params.arguments.title) {
        root.innerHTML = '<header class="bar">' + SB.brand() + '<span class="title">' + SB.esc(params.arguments.title) + '</span><span class="muted">Writing…</span></header>';
        reportSize();
      }
    } else if (msg.method === 'ui/notifications/tool-result') {
      onResult(params);
    } else if (msg.method === 'ui/notifications/tool-cancelled') {
      if (root && !input) root.innerHTML = SB.errorNote('Cancelled.');
      reportSize();
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      applyContext(params);
      if (params.displayMode || params.availableDisplayModes) render();
    } else if (msg.method === 'ui/resource-teardown' && msg.id != null) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'ping' && msg.id != null) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  });

  if (window.ResizeObserver) new ResizeObserver(reportSize).observe(document.documentElement);

  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'sideboard', version: '1' },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] }
  }).then(function (res) {
    hostCaps = (res && res.hostCapabilities) || {};
    applyContext(res && res.hostContext);
    notify('ui/notifications/initialized', {});
    render();
  }, function () {
    notify('ui/notifications/initialized', {});
  });

  window.__sbCard = {
    state: function () { return { kind: KIND, input: input, hostCaps: hostCaps, sent: sent }; }
  };
})();
`;
