import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cloudPushPlan, notificationHandler, parseCloudPushData, parsePushData, sessionTokensForPush } from '../../../../apps/mobile/push-plan.ts';
import { cloudPushMessage } from './push.js';

describe('phone push plan', () => {
  it('registers every Mac except one with alerts off', () => {
    expect(
      sessionTokensForPush([
        { sessionToken: 'work', notify: true },
        { sessionToken: 'home' },
        { sessionToken: 'quiet', notify: false },
      ]),
    ).toEqual(['work', 'home']);
  });

  it('reads only the ids from a notification', () => {
    expect(parsePushData({ deviceId: 'mac-1', chatId: 'chat-1234', body: 'secret' })).toEqual({
      deviceId: 'mac-1',
      chatId: 'chat-1234',
    });
    expect(parsePushData(null)).toBeNull();
  });

  it('asks for cloud alerts while enrolled with a Mac that may alert, and stops them otherwise', () => {
    expect(cloudPushPlan({ enrolled: 'cloud-a', sessionTokens: ['t'], asked: null })).toEqual({ deviceId: 'cloud-a', on: true });
    expect(cloudPushPlan({ enrolled: 'cloud-a', sessionTokens: [], asked: 'cloud-a' })).toEqual({ deviceId: 'cloud-a', on: false });
    expect(cloudPushPlan({ enrolled: null, sessionTokens: ['t'], asked: 'cloud-a' })).toEqual({ deviceId: 'cloud-a', on: false });
    expect(cloudPushPlan({ enrolled: null, sessionTokens: ['t'], asked: null })).toBeNull();
  });

  it('tells a cloud alert from a chat alert', () => {
    const { data } = cloudPushMessage({ to: 'ExponentPushToken[abcdefgh]', id: 'i'.repeat(22), kind: 'needs_you' });
    expect(parseCloudPushData(data)).toEqual({ id: 'i'.repeat(22), kind: 'needs_you' });
    // An app from before cloud alerts reads it as nothing to open.
    expect(parsePushData(data)).toBeNull();
    expect(parseCloudPushData({ deviceId: 'mac-1', chatId: 'chat-1234', kind: 'needs_you' })).toBeNull();
  });

  it('shows a cloud alert with the app open, and not a chat alert', async () => {
    const shown = (data: unknown) => notificationHandler.handleNotification({ request: { content: { data } } });
    for (const kind of ['needs_you', 'ask', 'waiting'] as const) {
      const { data } = cloudPushMessage({ to: 'ExponentPushToken[abcdefgh]', id: 'i'.repeat(22), kind });
      expect(await shown(data)).toEqual({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false });
    }
    for (const data of [{ deviceId: 'mac-1', chatId: 'chat-1234', kind: 'needs_you' }, undefined]) {
      expect(await shown(data)).toEqual({ shouldShowBanner: false, shouldShowList: false, shouldPlaySound: false, shouldSetBadge: false });
    }
    const app = readFileSync(new URL('../../../../apps/mobile/push.ts', import.meta.url), 'utf8');
    expect(app).toContain('setNotificationHandler(notificationHandler)');
  });

  it('reads the enrolled key from where the cloud client saves it', () => {
    const at = (file: string) => readFileSync(new URL(`../../../../apps/mobile/${file}`, import.meta.url), 'utf8');
    const name = /SECRET_KEY = '([^']+)'/.exec(at('phone-cloud-core.ts'))?.[1];
    expect(name).toBeTruthy();
    expect(at('push.ts')).toContain(`CLOUD_KEY = '${name}'`);
  });
});
