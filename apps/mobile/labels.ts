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

/**
 * A chat row's status line, or null when the row needs none. A stopped chat
 * shows its reason: the Mac sends a stopped chat's lastError only when it is
 * a real reason (a `stop_chat` note), never a canned "Stopped by the user".
 */
export function rowStatus(chat: { status: string; lastError?: string }): { text: string; dot: 'dotRun' | 'dotErr' | 'dotOff' } | null {
  const text = agentStatus(chat.status);
  if (text === 'Running') return { text, dot: 'dotRun' };
  if (text === 'Error') return { text: chat.lastError ? `${text} · ${chat.lastError}` : text, dot: 'dotErr' };
  return text === 'Stopped' && chat.lastError ? { text: `${text} · ${chat.lastError}`, dot: 'dotOff' } : null;
}

/** The red Stopped note at the end of a chat: only while it is still failed or stopped, never over a new reply. */
export function showsStopNotice(chat: { status: string; lastError?: string }): boolean {
  return Boolean(chat.lastError) && ['error', 'broken', 'stopped'].includes(chat.status);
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
