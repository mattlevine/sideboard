import { afterEach, describe, expect, it } from 'vitest';
import { cloudPushOpened, dismissedAlertStore, dismissKey, onCloudPushOpened, phoneNoticeAlerts } from '../../../../apps/mobile/phone-cloud-alerts.ts';
import { PhoneAskFeed } from '../../../../apps/mobile/phone-cloud-asks.ts';
import { typedInSheet } from '../../../../apps/mobile/phone-cloud-chat.ts';
import type { CloudClient } from './client/cloud-client.js';
import { resumeSession } from './client/client-flows.js';
import { openCards, raiseCard, resolveCard } from './host/host-journal-ops.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

/**
 * The cloud host's notices on the phone (apps/mobile/phone-cloud-alerts.ts),
 * through the phone's own feed against a real relay and cloud host. What needs
 * a device: the React Native rows, AsyncStorage, and a tapped push.
 */

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: async (key: string) => items.get(key) ?? null,
    setItem: async (key: string, value: string) => void items.set(key, value),
  };
}

describe('phone notice alerts', () => {
  it('words them like the Mac, and says where the limits are for a budget or cap only', () => {
    const alerts = phoneNoticeAlerts([
      { askId: 'spend-100-1', title: 'Monthly spend budget reached' },
      { askId: 'cap-max_running-abc', title: 'All cloud workspaces are busy' },
      { askId: 'archive-ws_1', title: 'Waiting for a device to keep a copy' },
    ]);
    expect(alerts.map((a) => [a.id, a.title])).toEqual([
      ['spend-100-1', 'Monthly spend budget reached'],
      ['cap-max_running-abc', 'All cloud workspaces are busy'],
      ['archive-ws_1', 'Waiting for a device to keep a copy'],
    ]);
    const limits = 'From your cloud host. On your Mac, Settings → Cloud shows the limits, set in ~/.sideboard/cloud/stack.toml.';
    expect(alerts.map((a) => a.text)).toEqual([limits, limits, 'From your cloud host.']);
  });

  it('keeps what was dismissed across app starts, and forgets an id the host no longer lists', async () => {
    const storage = memoryStorage();
    const first = dismissedAlertStore(storage);
    await first.load();
    first.add('spend-80-1');
    first.add('cap-a');

    const second = dismissedAlertStore(storage);
    await second.load();
    expect([second.has('spend-80-1'), second.has('cap-a')]).toEqual([true, true]);
    second.keep(new Set(['cap-a']));

    const third = dismissedAlertStore(storage);
    await third.load();
    expect([third.has('spend-80-1'), third.has('cap-a')]).toEqual([false, true]);
  });

  it('hides nothing when the saved list cannot be read, and reads again next time', async () => {
    const storage = memoryStorage();
    storage.items.set('sideboard.cloud.dismissedNotices', '["cap-a"]');
    let fails = true;
    const store = dismissedAlertStore({ ...storage, getItem: async (key) => (fails ? Promise.reject(new Error('no storage')) : storage.getItem(key)) });
    await store.load();
    expect(store.has('cap-a')).toBe(false);
    fails = false;
    await store.load();
    expect(store.has('cap-a')).toBe(true);
  });

  it('dismisses one raise of an id, or the id alone when the host does not say which', () => {
    const [stamped, old] = phoneNoticeAlerts([
      { askId: 'spend-100-1', title: 'Monthly spend budget reached', raised: 'r1' },
      { askId: 'spend-80-1', title: 'Spent' },
    ]);
    expect([dismissKey(stamped!), dismissKey(old!)]).toEqual(['spend-100-1@r1', 'spend-80-1']);
  });

  it('tells a list on screen that a cloud push was tapped', () => {
    let taps = 0;
    const off = onCloudPushOpened(() => taps++);
    cloudPushOpened();
    off();
    cloudPushOpened();
    expect(taps).toBe(1);
  });
});

describe('text typed in a chat sheet that a tapped push closed', () => {
  /** A send that the test lets finish. */
  function sending(sheet: ReturnType<typeof typedInSheet>, text: string) {
    let finish: (sent: boolean) => void = () => {};
    const done = sheet.send(text, () => new Promise<boolean>((resolve) => (finish = resolve)));
    return async (sent: boolean) => {
      finish(sent);
      await done;
    };
  }

  it('is there when the chat opens again', () => {
    typedInSheet('typed-1').closedByPush('half a thought');
    const again = typedInSheet('typed-1');
    expect(again.kept()).toBe('half a thought');
    again.opened();
    expect(typedInSheet('typed-1').kept()).toBe('');
  });

  it('is not offered again while it is on its way, or once it went', async () => {
    const sheet = typedInSheet('typed-2');
    const finish = sending(sheet, 'ship it');
    sheet.closedByPush('ship it');
    // Opened again before the send is done: nothing to tap Send on a second time.
    expect(typedInSheet('typed-2').kept()).toBe('');
    await finish(true);
    expect(typedInSheet('typed-2').kept()).toBe('');
  });

  it('comes back when it did not go', async () => {
    const sheet = typedInSheet('typed-3');
    const finish = sending(sheet, 'ship it');
    sheet.closedByPush('ship it');
    await finish(false);
    expect(typedInSheet('typed-3').kept()).toBe('ship it');
  });

  it('is left to the composer when the sheet stayed open', async () => {
    const sheet = typedInSheet('typed-4');
    await sending(sheet, 'ship it')(false);
    expect(typedInSheet('typed-4').kept()).toBe('');
    // After a failed send, what is in the composer is typed text again.
    sheet.closedByPush('ship it, please');
    expect(typedInSheet('typed-4').kept()).toBe('ship it, please');
  });
});

describe('the phone’s feed of host notices', { timeout: 40_000 }, () => {
  let stack: CloudStack;
  const feeds: PhoneAskFeed[] = [];
  afterEach(async () => {
    for (const feed of feeds.splice(0)) feed.stop();
    await stack?.close();
  });

  async function phoneOnCloud() {
    stack = await startCloudStack();
    await stack.startHost();
    await until(() => stack.host.relayMerged);
    const { mac } = await approveAsOwner(stack);
    return addPhone(stack, mac);
  }

  function feedFor(phone: CloudClient, storage = memoryStorage()) {
    const feed = new PhoneAskFeed(
      async () => {
        await resumeSession(phone);
        return phone;
      },
      100,
      undefined,
      dismissedAlertStore(storage),
    );
    feeds.push(feed);
    return feed;
  }

  const notice = (askId: string, title: string) => raiseCard(stack.host, { askId, kind: 'notice', fields: { title } });
  const titles = (feed: PhoneAskFeed) => feed.alerts().map((a) => a.title);

  it('lists a notice, keeps it dismissed after a restart, and shows it again once the host raises it anew', async () => {
    const phone = await phoneOnCloud();
    const storage = memoryStorage();
    notice('spend-100-7', 'Monthly spend budget reached');
    const feed = feedFor(phone, storage);
    let drawn = 0;
    let last: unknown;
    feed.subscribe((asks) => {
      drawn++;
      last = asks;
    });
    await feed.start();
    expect(titles(feed)).toEqual(['Monthly spend budget reached']);

    // One raised while the app is open arrives by itself.
    notice('cap-max_running-x', 'All cloud workspaces are busy');
    await until(() => feed.alerts().length === 2, 5000, 'second notice');

    const before = { drawn, last };
    feed.dismissAlert('spend-100-7');
    expect(titles(feed)).toEqual(['All cloud workspaces are busy']);
    expect(drawn).toBe(before.drawn + 1);
    // React draws again only for a new array.
    expect(last).not.toBe(before.last);
    await feed.refreshNow();
    expect(titles(feed)).toEqual(['All cloud workspaces are busy']);

    feed.stop();
    const again = feedFor(phone, storage);
    await again.start();
    expect(titles(again)).toEqual(['All cloud workspaces are busy']);

    // Raising a card that is still open is the same raise: it stays dismissed.
    notice('spend-100-7', 'Monthly spend budget reached');
    await again.refreshNow();
    expect(titles(again)).toEqual(['All cloud workspaces are busy']);

    // The budget is raised, then reached again under the same id, with the app open.
    resolveCard(stack.host, 'spend-100-7', 'budget-raised');
    await until(() => !storage.items.get('sideboard.cloud.dismissedNotices')!.includes('spend-100-7'), 5000, 'forgotten');
    notice('spend-100-7', 'Monthly spend budget reached');
    await until(() => again.alerts().length === 2, 5000, 'shown again');
  });

  it('shows a budget stop raised again while the app was closed, and keeps a dismissal across a host restart', async () => {
    const phone = await phoneOnCloud();
    const storage = memoryStorage();
    notice('spend-100-7', 'Monthly spend budget reached');
    const first = feedFor(phone, storage);
    await first.start();
    first.dismissAlert('spend-100-7');
    first.stop();

    // A boot raises the open card again, under the same stamp.
    const stamp = () => openCards(stack.host)['spend-100-7']!.fields.raised;
    const stamped = stamp();
    expect(stamped).toEqual(expect.any(String));
    await stack.startHost();
    await until(() => stack.host.relayMerged);
    expect(stamp()).toBe(stamped);
    const second = feedFor(phone, storage);
    await second.start();
    await until(() => second.connected, 5000, 'connected again');
    expect(titles(second)).toEqual([]);
    second.stop();

    // Nothing is running on the phone for either of these.
    resolveCard(stack.host, 'spend-100-7', 'budget-raised');
    notice('spend-100-7', 'Monthly spend budget reached');
    expect(stamp()).not.toBe(stamped);
    const third = feedFor(phone, storage);
    await third.start();
    await until(() => third.alerts().length === 1, 5000, 'shown again');
    expect(titles(third)).toEqual(['Monthly spend budget reached']);
  });
});
