import { describe, expect, it } from 'vitest';
import {
  PHONE_MCP_SHELL_BASE_URL,
  phoneMcpShellHtml,
  phoneMcpShellSource,
  scriptJson,
} from '../../../../apps/mobile/phone-mcp-shell';

const card = `<!doctype html><html><head><title>Card</title></head><body>
<div id="root"></div>
<script>window.__card = "</script>";</script>
<script>document.getElementById('root').textContent = 'ok';</script>
</body></html>`;

function shell(overrides: Partial<Parameters<typeof phoneMcpShellHtml>[0]> = {}) {
  return phoneMcpShellHtml(
    {
      server: 'claude_ai_Scholar_MCP',
      tool: 'show_study_plan',
      html: card,
      csp: "default-src 'none'",
      input: { topic: '</script><b>x</b>' },
      resultText: '{"note":"</script>"}',
      isError: false,
      ...overrides,
    },
    'card-key',
  );
}

describe('phoneMcpShellHtml', () => {
  it('keeps the card inside the shell script when the card has </script>', () => {
    const html = shell();
    // The shell's own script is the only one that closes.
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    const body = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
    expect(body).toContain('frame.srcdoc = APP_HTML;');
    expect(body).toContain('document.addEventListener');
  });

  it('round-trips the card, input, and result through the inlined literals', () => {
    const html = shell();
    const literal = (name: string) => {
      const m = html.match(new RegExp(`const ${name} = (.*);\\n`));
      return JSON.parse(m?.[1] ?? 'null') as unknown;
    };
    const appHtml = literal('APP_HTML') as string;
    expect(appHtml).toContain('<script>window.__card = "</script>";</script>');
    expect(appHtml).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`);
    expect(literal('INPUT')).toEqual({ topic: '</script><b>x</b>' });
    expect(literal('RESULT_TEXT')).toBe('{"note":"</script>"}');
  });

  it('writes the head itself, with the policy first, however the card is written', () => {
    const start = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'">`;
    for (const html of [card, '<header>x</header>', '<!-- <head> --><p>x</p>', '<p>x</p>']) {
      const appHtml = JSON.parse(shell({ html }).match(/const APP_HTML = (.*);\n/)![1]!) as string;
      // The shell's tap script sits between the two.
      expect(appHtml.startsWith(start)).toBe(true);
      expect(appHtml.endsWith(html)).toBe(true);
    }
  });

  it('gives the card no maxHeight, so a tall card grows and the chat scrolls it', () => {
    const html = shell();
    expect(html).toContain('containerDimensions: { maxWidth:');
    expect(html).not.toContain('maxHeight');
  });
});

describe('scriptJson', () => {
  it('escapes every < and still parses back to the same value', () => {
    const value = { '<k>': '</script><!--<script>' };
    const out = scriptJson(value);
    expect(out).not.toContain('<');
    expect(JSON.parse(out)).toEqual(value);
  });

  it('loads the shell from an https base so the card is a secure context', () => {
    // about:blank (no baseUrl) is not a secure context in WebKit, so
    // crypto.randomUUID is undefined and Scholar's quiz player throws on mount.
    expect(new URL(PHONE_MCP_SHELL_BASE_URL).protocol).toBe('https:');
    expect(phoneMcpShellSource('<p>x</p>')).toEqual({
      html: '<p>x</p>',
      baseUrl: PHONE_MCP_SHELL_BASE_URL,
    });
  });
});
