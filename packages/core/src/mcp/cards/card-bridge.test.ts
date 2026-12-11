import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CARD_BRIDGE_JS } from './card-bridge.js';
import { CARD_RENDER_JS } from './card-render.js';

type Msg = Record<string, any>;

/** Just enough window/document for the bridge: root element, postMessage, listeners. */
function mountCard(kind: string) {
  const sent: Msg[] = [];
  const listeners: Array<(ev: { source: unknown; data: unknown }) => void> = [];
  const parent = { postMessage: (m: Msg) => sent.push(m) };
  const frameWin = {};
  const frame = { contentWindow: frameWin, srcdoc: '', style: {} as Record<string, string> };
  const clicks: Array<(ev: unknown) => void> = [];
  const root = {
    innerHTML: '',
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (type === 'click') clicks.push(fn);
    },
    insertAdjacentHTML(_where: string, html: string) {
      this.innerHTML += html;
    },
    querySelector(sel: string) {
      return sel === '[data-artifact-frame]' && this.innerHTML.includes('data-artifact-frame') ? frame : null;
    },
    querySelectorAll() {
      return [];
    },
  };
  const docEl = {
    getAttribute: (n: string) => (n === 'data-card' ? kind : null),
    setAttribute(n: string, v: string) {
      (this as Record<string, unknown>)[`attr:${n}`] = v;
    },
    style: { setProperty() {} },
    getBoundingClientRect: () => ({ width: 400, height: 120 }),
  };
  const win: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, fn: (ev: { source: unknown; data: unknown }) => void) => {
      if (type === 'message') listeners.push(fn);
    },
  };
  const ctx = vm.createContext({
    window: win,
    document: { documentElement: docEl, getElementById: () => root },
    Promise,
    isFinite,
  });
  vm.runInContext(`${CARD_RENDER_JS}\n${CARD_BRIDGE_JS}`, ctx);
  const deliver = (data: unknown, source: unknown = parent) => {
    for (const fn of listeners) fn({ source, data });
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** Click a fake element carrying these attributes (the handler walks up to root). */
  const click = (attrs: Record<string, string>) => {
    const el = {
      disabled: false,
      textContent: '',
      title: '',
      parentNode: root,
      getAttribute: (n: string) => attrs[n] ?? null,
    };
    for (const fn of clicks) fn({ target: el, preventDefault() {} });
    return el;
  };
  return { sent, deliver, flush, root, frame, frameWin, docEl, click };
}

async function initialized(kind: string, hostContext: Record<string, unknown> = {}) {
  const card = mountCard(kind);
  const init = card.sent.find((m) => m.method === 'ui/initialize')!;
  card.deliver({ jsonrpc: '2.0', id: init.id, result: { protocolVersion: '2026-01-26', hostCapabilities: {}, hostContext } });
  await card.flush();
  return card;
}

describe('card bridge', () => {
  it('initializes with the host, then says initialized', async () => {
    const card = mountCard('board');
    const init = card.sent[0]!;
    expect(init.method).toBe('ui/initialize');
    expect(init.params.protocolVersion).toBe('2026-01-26');
    expect(card.sent.some((m) => m.method === 'ui/notifications/initialized')).toBe(false);
    card.deliver({ jsonrpc: '2.0', id: init.id, result: { hostContext: { theme: 'dark' } } });
    await card.flush();
    expect(card.sent.some((m) => m.method === 'ui/notifications/initialized')).toBe(true);
    expect((card.docEl as Record<string, unknown>)['attr:data-theme']).toBe('dark');
  });

  it('draws the board from the tool result and reports its size', async () => {
    const card = await initialized('board');
    const board = { columns: { review: [{ kind: 'thread', id: 'x', title: 'Cards', status: 'idle', repoPath: '/r/a' }] }, hidden: {} };
    card.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [{ type: 'text', text: JSON.stringify(board) }] },
    });
    expect(card.root.innerHTML).toContain('Cards');
    expect(card.sent.some((m) => m.method === 'ui/notifications/size-changed')).toBe(true);
  });

  it('falls back to a note when the board text is not JSON (clipped)', async () => {
    const card = await initialized('board');
    card.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: '{"columns": …clipped' }] } });
    expect(card.root.innerHTML).toContain('too large to draw here');
  });

  it('ignores protocol messages that do not come from the host window', async () => {
    const card = await initialized('artifact');
    card.deliver(
      { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { type: 'markdown', title: 'Forged', content: 'x' } } },
      {},
    );
    expect(card.root.innerHTML).toBe('');
  });

  it('fills the nested frame by srcdoc and takes only a height from it', async () => {
    const card = await initialized('artifact');
    card.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { type: 'html', title: 'Chart', content: '<h1>hi</h1>' } },
    });
    expect(card.root.innerHTML).toContain('sandbox="allow-scripts"');
    expect(card.frame.srcdoc).toContain('<h1>hi</h1>');
    const before = card.sent.length;
    // A forged protocol message from the artifact frame goes nowhere.
    card.deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { type: 'markdown', content: 'pwned' } } }, card.frameWin);
    expect(card.root.innerHTML).not.toContain('pwned');
    card.deliver({ sbArtifactHeight: 99999 }, card.frameWin);
    expect(card.frame.style.height).toBe('1600px');
    expect(card.sent.slice(before).every((m) => m.method === 'ui/notifications/size-changed')).toBe(true);
  });

  it('answers ping and teardown requests', async () => {
    const card = await initialized('question');
    card.deliver({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
    card.deliver({ jsonrpc: '2.0', id: 't1', method: 'ui/resource-teardown', params: {} });
    expect(card.sent.filter((m) => m.id === 'p1' || m.id === 't1').map((m) => m.result)).toEqual([{}, {}]);
  });

  it('Open asks the host to open the sideboard://chat link, and nothing else', async () => {
    const card = await initialized('fleet');
    const before = card.sent.length;
    const el = card.click({ 'data-act': 'open', 'data-chat-link': 'sideboard://chat/w1' });
    const req = card.sent[before]!;
    expect(req).toMatchObject({ method: 'ui/open-link', params: { url: 'sideboard://chat/w1' } });
    expect(el.disabled).toBe(true);
    card.deliver({ jsonrpc: '2.0', id: req.id, result: {} });
    await card.flush();
    expect(el.disabled).toBe(false);
    expect(el.textContent).toBe('Open');
    expect(card.sent.slice(before).filter((m) => m.method === 'ui/open-link')).toHaveLength(1);
  });

  it('Open goes through the https page when the host only opens https links', async () => {
    const card = await initialized('board');
    const before = card.sent.length;
    const el = card.click({ 'data-act': 'open', 'data-chat-link': 'sideboard://chat/t1' });
    // Claude desktop: not an error response, a result with isError.
    card.deliver({ jsonrpc: '2.0', id: card.sent[before]!.id, result: { isError: true } });
    await card.flush();
    const web = card.sent[before + 1]!;
    expect(web).toMatchObject({
      method: 'ui/open-link',
      params: { url: 'https://www.sideboard.build/open/#chat/t1' },
    });
    expect(el.disabled).toBe(true);
    card.deliver({ jsonrpc: '2.0', id: web.id, result: { isError: false } });
    await card.flush();
    expect(el.disabled).toBe(false);
    expect(el.textContent).toBe('Open');
  });

  it('Open says so when the host refuses both links, and can be tried again', async () => {
    const card = await initialized('board');
    const before = card.sent.length;
    const el = card.click({ 'data-act': 'open', 'data-chat-link': 'sideboard://chat/t1' });
    card.deliver({ jsonrpc: '2.0', id: card.sent[before]!.id, error: { code: -32000, message: 'scheme not allowed' } });
    await card.flush();
    card.deliver({ jsonrpc: '2.0', id: card.sent[before + 1]!.id, result: { isError: true } });
    await card.flush();
    expect(el.textContent).toBe('Can’t open');
    expect(el.disabled).toBe(false);
  });

  it('Open will not send any other link, and data-href stays http(s) only', async () => {
    const card = await initialized('board');
    const before = card.sent.length;
    card.click({ 'data-act': 'open', 'data-chat-link': 'sideboard://file/secret.txt' });
    card.click({ 'data-href': 'sideboard://chat/t1' });
    card.click({ 'data-href': 'javascript:alert(1)' });
    expect(card.sent.slice(before).some((m) => m.method === 'ui/open-link')).toBe(false);
  });

  it('never calls server tools', async () => {
    const card = await initialized('question');
    card.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { questions: [{ question: 'Q?', options: [{ label: 'A' }, { label: 'B' }] }] } },
    });
    expect(card.root.innerHTML).toContain('Send answer');
    expect(card.sent.some((m) => m.method === 'tools/call')).toBe(false);
    expect(card.sent.some((m) => m.method === 'ui/message')).toBe(false);
  });
});
