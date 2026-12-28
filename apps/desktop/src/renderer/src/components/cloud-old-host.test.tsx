// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { CloudGithubApp } from './CloudGithubApp';
import { CloudSignIns } from './CloudSignIns';

// `cloud deploy` does not change the code of a host that exists: an old one needs `cloud upgrade`.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function textOf(card: ComponentType) {
  const answers: Record<string, unknown> = {
    getCloudGithubApp: async () => ({ supported: false, apps: [], missing: [] }),
    getCloudSignIns: async () => ({ supported: false, services: [] }),
  };
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(answers, {
    get: (target, key: string) => (key in target ? target[key] : /^on[A-Z]/.test(key) ? () => () => {} : () => Promise.resolve(null)),
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  act(() => root.render(createElement(card)));
  for (let i = 0; i < 8; i++) await act(async () => await Promise.resolve());
  const text = container.textContent ?? '';
  act(() => root.unmount());
  return text;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('Settings → Cloud with a host from an older release', () => {
  it.each([
    ['GitHub', CloudGithubApp],
    ['Claude and ChatGPT', CloudSignIns],
  ])('%s says to upgrade it', async (_title, card) => {
    expect(await textOf(card)).toContain('Your cloud host is from an older release. Run sideboard cloud upgrade to update it.');
  });
});
