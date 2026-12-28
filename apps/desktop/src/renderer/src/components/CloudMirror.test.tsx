// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CloudMirror, idleNotice, MIRROR_NOTICE } from './CloudMirror';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const off = { on: false, stopping: false, firstSent: [] as { path: string; name: string }[], envFiles: [] as { workspaceId: string; project: string; title: string; sent: string[]; left: string[] }[], chats: 0, syncedAt: null, error: null, projects: [
  { path: '/repos/app', name: 'app', kept: false, github: true, reached: true },
  { path: '/repos/site', name: 'site', kept: false, github: true, reached: false },
  { path: '/repos/notes', name: 'notes', kept: false, github: false, reached: false },
  { path: '/repos/private', name: 'private', kept: true, github: true, reached: true },
] };

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Settings → Cloud → Your chats', () => {
  it('says what goes up before anything does, and starts only on the button', async () => {
    const setCloudMirror = vi.fn(async (change: { start?: boolean }) => (change.start ? { ...off, on: true, chats: 2, syncedAt: 1 } : off));
    (window as unknown as { sideboard: unknown }).sideboard = {
      getCloudMirror: async () => off,
      setCloudMirror,
      getCloudStatus: async () => null,
      onCloudChanged: () => () => {},
    };
    await act(async () => root.render(createElement(CloudMirror)));
    expect(container.textContent).toContain(MIRROR_NOTICE);
    expect(container.textContent).toContain('Nothing has been sent.');
    // Nor any env file, before copying was ever turned on.
    expect(container.textContent).toContain(idleNotice(false));
    expect(container.textContent).not.toContain('already are');
    // Every project that could go: the host has not been asked which it reaches.
    expect(container.textContent).toContain('if your GitHub App reaches them: app, site.');
    expect(setCloudMirror).not.toHaveBeenCalled();

    const keep = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => keep.click());
    expect(setCloudMirror).toHaveBeenLastCalledWith({ keep: { path: '/repos/app', kept: true } });

    const start = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Start copying')!;
    await act(async () => start.click());
    expect(setCloudMirror).toHaveBeenLastCalledWith({ start: true });
    expect(container.textContent).toContain('2 chats');
    expect(container.textContent).toContain('Copied to your cloud: app.');
    expect(container.textContent).toContain('Stop and delete the copy');
    expect(container.textContent).toContain('Their env files already are, with their secrets.');
  });

  it('offers idle workspaces to someone already copying, until they say yes', async () => {
    const setCloudMirror = vi.fn(async () => ({ ...off, on: true, idle: true }));
    (window as unknown as { sideboard: unknown }).sideboard = {
      getCloudMirror: async () => ({ ...off, on: true, idle: false }),
      setCloudMirror,
      getCloudStatus: async () => null,
      onCloudChanged: () => () => {},
    };
    await act(async () => root.render(createElement(CloudMirror)));
    expect(container.textContent).toContain(idleNotice(true));
    const button = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Copy idle workspaces');
    await act(async () => button()!.click());
    expect(setCloudMirror).toHaveBeenLastCalledWith({ idle: true });
    expect(button()).toBeUndefined();
  });

  it('names the env files that went and what was left out', async () => {
    const envFiles = [{ workspaceId: 'w1', project: 'app', title: 'Fix login', sent: ['.env', 'apps/web/.env.local'], left: ['GH_TOKEN in .env (a GitHub, Fly or Sprites token)', 'vpn/office.ovpn (a VPN config or VPN credential)'] }];
    (window as unknown as { sideboard: unknown }).sideboard = {
      getCloudMirror: async () => ({ ...off, on: true, envFiles }),
      setCloudMirror: vi.fn(),
      getCloudStatus: async () => null,
      onCloudChanged: () => () => {},
    };
    await act(async () => root.render(createElement(CloudMirror)));
    expect(container.textContent).toContain('app · Fix login');
    expect(container.textContent).toContain('Sent: .env, apps/web/.env.local');
    expect(container.textContent).toContain('Left out: GH_TOKEN in .env (a GitHub, Fly or Sprites token); vpn/office.ovpn (a VPN config or VPN credential)');
  });

  it('says a project once, the first time it is sent', async () => {
    const first = { ...off, on: true, firstSent: [{ path: '/repos/site', name: 'site' }] };
    const setCloudMirror = vi.fn(async () => ({ ...off, on: true }));
    (window as unknown as { sideboard: unknown }).sideboard = {
      getCloudMirror: async () => first,
      setCloudMirror,
      getCloudStatus: async () => null,
      onCloudChanged: () => () => {},
    };
    await act(async () => root.render(createElement(CloudMirror)));
    expect(container.textContent).toContain('Sent to your cloud for the first time: site.');
    const ok = [...container.querySelectorAll('button')].find((b) => b.textContent === 'OK')!;
    await act(async () => ok.click());
    expect(setCloudMirror).toHaveBeenLastCalledWith({ seen: ['/repos/site'] });
    expect(container.textContent).not.toContain('for the first time');
  });
});
