/**
 * In WebKit, the iPhone's engine: a card's message counts as tapped only after a
 * real tap, however the app's replies arrive. Needs macOS and `swiftc`;
 * `REQUIRE_WEBKIT_TEST=1` (the macOS CI job) never skips.
 */
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compiled, harnessDir } from './testing/run-electron';

function hasSwift(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** `say(id, text)` in the card: an MCP Apps chat message. */
const CARD = `<button id="b" style="position:fixed;inset:0;width:100%;height:100%">x</button>
<script>
  const say = (id, text) =>
    parent.postMessage({ jsonrpc: '2.0', id: id, method: 'ui/message', params: { content: { text: text } } }, '*');
  // Asks on its own, and again on each refusal.
  let again = 2;
  addEventListener('message', (e) => {
    b.click();  // with whatever gesture the reply came in
    if (e.data && e.data.error && e.data.id < 10 && again-- > 0) say(e.data.id + 1, 'again');
  });
  setTimeout(() => say(1, 'unasked'), 500);
  // Its own clicks, and a guess at what the tap report looks like.
  setTimeout(() => {
    b.click();
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    parent.postMessage('sb-tap:guess', '*');
    say(10, 'faked');
  }, 1200);
  setTimeout(() => say(11, document.documentElement.outerHTML.includes('document.current' + 'Script') ? 'saw' : 'blind'), 1600);
  // One tap, two messages.
  b.addEventListener('click', (e) => { if (e.isTrusted) { say(20, 'tapped'); say(21, 'second'); } });
</script>`;

interface Sent {
  kind: string;
  id: number;
  text: string;
  tapped: boolean;
  key: string;
  fromShell: boolean;
}

describe.skipIf(!(process.env.REQUIRE_WEBKIT_TEST === '1' || hasSwift()))('the phone card shell in WebKit', () => {
  let dir = '';
  let result: { got: Sent[] };

  beforeAll(async () => {
    dir = harnessDir();
    const shell = join(dir, 'shell.mjs');
    writeFileSync(shell, await compiled('../../mobile/phone-mcp-shell.ts', 'esm'));
    const { phoneMcpShellHtml } = await import(pathToFileURL(shell).href);
    const view = { server: 's', tool: 't', csp: "default-src 'unsafe-inline'", input: {}, resultText: '', isError: false };
    writeFileSync(join(dir, 'shell.html'), phoneMcpShellHtml({ ...view, html: CARD }, 'card-key'));
    const host = join(dir, 'host');
    execFileSync('xcrun', ['swiftc', '-o', host, join(__dirname, 'testing/phone-shell-webkit.swift')], { stdio: 'pipe' });
    result = JSON.parse(execFileSync(host, [join(dir, 'shell.html')], { encoding: 'utf8', timeout: 60_000 }));
  }, 240_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const chats = () => result.got.filter((m) => m.kind === 'chat');

  it('counts nothing as a tap before one, the card asking again on each reply included', () => {
    const early = chats().filter((m) => m.id < 20);
    // Both "again" asks show that the replies arrived and were answered.
    expect(early.map((m) => m.id)).toEqual(expect.arrayContaining([1, 2, 3, 10, 11]));
    expect(early.filter((m) => m.tapped)).toEqual([]);
    expect(early.find((m) => m.id === 11)?.text).toBe('blind');
  });

  it('counts a real tap once', () => {
    expect(chats().filter((m) => m.id >= 20).map((m) => [m.id, m.tapped])).toEqual([
      [20, true],
      [21, false],
    ]);
  });
});
