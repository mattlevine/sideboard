export function historyCount(total: number, filtered: boolean): string {
  if (filtered) return total === 1 ? '1 match' : `${total} matches`;
  return total === 1 ? '1 archived chat' : `${total} archived chats`;
}

export function agentStatus(status: string): string {
  if (status === 'running' || status === 'queued') return 'Running';
  if (status === 'error' || status === 'broken') return 'Error';
  if (status === 'stopped') return 'Stopped';
  return 'Idle';
}

export function desktopStatus(desktop: { expired: boolean; online: boolean | null }): string {
  if (desktop.expired) return 'Pair again';
  if (desktop.online === null) return 'Checking…';
  return desktop.online ? 'Online' : 'Offline';
}

/** Same composer hints as the desktop, without the chat title. */
export function composerPlaceholder(input: {
  orchestration: boolean;
  status?: string;
  /** Mac Settings → Advanced. Omitted before the sidebar arrives; steer is the default. */
  followUp?: 'steer' | 'queue';
}): string {
  if (input.status === 'running' || input.status === 'queued') {
    return input.followUp === 'queue'
      ? 'Queued when you send…'
      : 'Steer — send now to add to the chat…';
  }
  // One line on a phone. The desktop placeholder wraps here.
  if (input.orchestration) return 'Describe a goal to plan and run';
  return 'Ask for a change or run /commands';
}

export function onMac(screen: string): boolean {
  return screen === 'chat' || screen === 'agents' || screen === 'history';
}
