/**
 * `about:` navigations never reach the main process's `will-navigate` (they load
 * no URL), so the window guard cannot refuse them. The page can: the Navigation
 * API cancels them, from the preload's isolated world where page code cannot
 * remove the listener.
 */

type NavigateEvent = { destination: { url: string }; preventDefault(): void };

export function lockAboutNavigation(): void {
  // `globalThis` is the window here; the preload is compiled without DOM types.
  const { navigation } = globalThis as unknown as {
    navigation: { addEventListener(type: 'navigate', listener: (event: NavigateEvent) => void): void };
  };
  navigation.addEventListener('navigate', (event) => {
    if (event.destination.url.startsWith('about:')) event.preventDefault();
  });
}
