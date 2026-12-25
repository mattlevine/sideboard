import { describe, expect, it } from 'vitest';
import { artifactLinkGate } from './artifact-open-link';

const frame = { contentWindow: {} };
const clicked = { source: frame.contentWindow, userActivation: { isActive: true } };

describe('artifactLinkGate', () => {
  it('needs a click in one of the pane’s frames', () => {
    const gate = artifactLinkGate();
    const url = 'https://example.com';
    expect(gate({ source: frame.contentWindow }, url, [frame])).toBeNull();
    expect(gate({ source: frame.contentWindow, userActivation: { isActive: false } }, url, [frame])).toBeNull();
    expect(gate({ ...clicked, source: {} }, url, [frame])).toBeNull();
    expect(gate({ ...clicked, source: null }, url, [{ contentWindow: null }])).toBeNull();
    expect(gate(clicked, url, [frame])).toBe(url);
  });

  it('allows http, https and mailto only', () => {
    const gate = artifactLinkGate();
    for (const url of ['file:///x', 'x-apple.systempreferences:a', 'javascript:alert(1)', 'example.com', 42]) {
      expect(gate(clicked, url, [frame])).toBeNull();
    }
    expect(gate(clicked, ' mailto:a@example.com ', [frame])).toBe('mailto:a@example.com');
  });

  it('opens one link at a time', () => {
    let time = 0;
    const gate = artifactLinkGate(() => time);
    expect(gate(clicked, 'https://a.example', [frame])).toBe('https://a.example');
    time = 500;
    expect(gate(clicked, 'https://b.example', [frame])).toBeNull();
    time = 1000;
    expect(gate(clicked, 'https://c.example', [frame])).toBe('https://c.example');
  });
});
