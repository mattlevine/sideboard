import { describe, expect, it } from 'vitest';
import type { ListedCloudRow } from '../lib/cloud-status';
import { cloudOnlyChats } from './SidebarCloudOnly';
import { chatCloudRows } from './CloudCards';

const chat = (chatId: string, title: string) => ({ chatId, title, turn: null, archived: false, owner: null, queued: 0 });
const row = (workspaceId: string, extra: Partial<ListedCloudRow> = {}): ListedCloudRow => ({
  workspaceId,
  title: workspaceId,
  repo: 'owner/app',
  machine: 'stopped',
  lifecycle: 'live',
  setup: null,
  chats: {},
  asks: {},
  sources: {},
  outOfDate: false,
  updatedAt: 1,
  answered: {},
  ...extra,
});

describe('work only in the cloud, in the sidebar', () => {
  it('lists each such chat once, idle, working or waiting, and none that is on this Mac', () => {
    const rows = [
      row('ws1', { chats: { idle: chat('idle', 'Idle one'), busy: chat('busy', 'Busy one'), mine: chat('mine', 'On the Mac') }, alone: ['idle', 'busy'], working: ['busy'], own: { mine: 't1' } }),
      row('ws2', { chats: { ask: chat('ask', 'Asking') }, alone: ['ask'], asks: { q: { askId: 'q', chatId: 'ask', header: 'Ship it?', options: [], resolvedBy: null, answer: null, at: 1, resolvedAt: null } } }),
    ];
    expect(cloudOnlyChats(rows, '').map((c) => [c.title, c.state])).toEqual([['Idle one', ''], ['Busy one', 'Working'], ['Asking', 'Waiting on you']]);
    expect(cloudOnlyChats(rows, 'busy').map((c) => c.chatId)).toEqual(['busy']);
  });

  it('shows a Mac chat the cards of every copy that has something for it', () => {
    const rows = [row('ws1', { own: { c: 't1' } }), row('ws2', { own: { c: 't1' } }), row('ws3', { own: { d: 't2' } })];
    expect(chatCloudRows(rows, 't1').map((f) => f.row.workspaceId)).toEqual(['ws1', 'ws2']);
  });
});
