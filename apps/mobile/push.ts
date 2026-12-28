import { useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { AppState } from 'react-native';
import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { hydratePhoneCloud, onPhoneCloudCleared, onPhoneCloudEnrolled, phoneCloudEnrolledFor, phoneCloudReadError } from './phone-cloud';
import { cloudPushPlan, hostedPushRelay, isExpoPushToken, parseCloudPushData, parsePushData, registerCloudPush, sessionTokensForPush } from './push-plan';

export { hostedPushRelay };

const EAS_PROJECT_ID = 'df689cd6-ee41-404d-868b-5d079dfa3e76';

export async function loadExpoPushToken(): Promise<string | null> {
  const Notifications = await import('expo-notifications');
  const current = await Notifications.getPermissionsAsync();
  const granted = current.granted || (await Notifications.requestPermissionsAsync()).granted;
  if (!granted) return null;
  const token = await Notifications.getExpoPushTokenAsync({ projectId: EAS_PROJECT_ID });
  return isExpoPushToken(token.data) ? token.data : null;
}

/** Where phone-cloud-core.ts keeps this phone's enrolled key (a core test holds the two together). */
const CLOUD_KEY = 'sideboard.cloud-client.device-secret';
/** The cloud host this phone last asked for alerts, so they can be turned off later. */
const CLOUD_ASKED = 'sideboard.cloud-push';
/** A phone just added to a cloud host may reach the relay before the Mac's entry for it does. */
const CLOUD_RETRY_MS = [5_000, 30_000, 120_000];

async function syncCloudPush(relayUrl: string, sessionTokens: string[]): Promise<boolean> {
  await hydratePhoneCloud();
  if (phoneCloudReadError()) return false; // unreadable is not "no longer on a cloud host"
  const plan = cloudPushPlan({ enrolled: phoneCloudEnrolledFor(), sessionTokens, asked: await AsyncStorage.getItem(CLOUD_ASKED) });
  if (!plan) return true;
  const secretKey = await SecureStore.getItemAsync(CLOUD_KEY);
  const token = plan.on ? await loadExpoPushToken() : '';
  if (!secretKey || token === null) return true; // no key, or alerts not allowed: asking again changes nothing
  const openSocket = (url: string) => new WebSocket(url) as unknown as WebSocketLike;
  if (!(await registerCloudPush({ openSocket, relayUrl, secretKey, token, sessionTokens, ...plan }))) return false;
  if (plan.on) await AsyncStorage.setItem(CLOUD_ASKED, plan.deviceId);
  else await AsyncStorage.removeItem(CLOUD_ASKED);
  return true;
}

/** One at a time, in order: a slow "on" must not land after the "off" that followed it. */
let cloudSync: Promise<unknown> = Promise.resolve();

/** Keeps the relay's binding for cloud alerts in step: on changes here, and on each return to the app. */
function useCloudPush(relayUrl: string, tokens: string): void {
  useEffect(() => {
    if (!hostedPushRelay(relayUrl)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const run = (attempt: number) => {
      if (timer) clearTimeout(timer);
      const synced = cloudSync.then(() => syncCloudPush(relayUrl, tokens.split('\n').filter(Boolean))).catch(() => false);
      cloudSync = synced;
      void synced.then((ok) => {
        if (!ok && !cancelled && attempt < CLOUD_RETRY_MS.length) timer = setTimeout(() => run(attempt + 1), CLOUD_RETRY_MS[attempt]);
      });
    };
    run(0);
    const offEnrolled = onPhoneCloudEnrolled(() => run(0));
    const offCleared = onPhoneCloudCleared(() => run(0));
    const active = AppState.addEventListener('change', (state) => (state === 'active' ? run(0) : undefined));
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      offEnrolled();
      offCleared();
      active.remove();
    };
  }, [relayUrl, tokens]);
}

/**
 * Registers this phone with Sideboard's relay and opens the chat from a tap.
 * A foreground alert is suppressed; the system shows it once the app is backgrounded.
 */
export function usePhonePush(opts: {
  relayUrl: string;
  /** The saved relay address and pairings have been read: until then an empty list means nothing. */
  loaded: boolean;
  desktops: Array<{ deviceId: string; sessionToken: string; notify?: boolean }>;
  send: (payload: object) => void;
  onSent?: () => void;
  handlers: { current: { openDesktop: (deviceId: string) => void; openChat: (chatId: string) => void; openCloud: () => void } };
}): { hasPending: () => boolean; takeDesktop: () => string | null; consumePending: (chatIds: Set<string>) => string | null } {
  const pending = useRef<string | null>(null);
  const pendingDesktop = useRef<string | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const tokens = sessionTokensForPush(opts.desktops).join('\n');
  const registered = useRef<string | null>(null);
  useCloudPush(opts.loaded ? opts.relayUrl : '', tokens);

  useEffect(() => {
    if (!hostedPushRelay(opts.relayUrl)) return;
    const sessionTokens = tokens.split('\n').filter(Boolean);
    if (sessionTokens.length === 0) {
      const token = registered.current;
      if (!token) return;
      registered.current = null;
      optsRef.current.onSent?.();
      optsRef.current.send({ type: 'push_register', token, sessionTokens: [] });
      return;
    }
    let cancelled = false;
    void loadExpoPushToken()
      .then((token) => {
        if (cancelled || !token) return;
        registered.current = token;
        optsRef.current.onSent?.();
        optsRef.current.send({ type: 'push_register', token, sessionTokens });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [opts.relayUrl, tokens]);

  useEffect(() => {
    let remove = (): void => undefined;
    let cancelled = false;
    void import('expo-notifications')
      .then((Notifications) => {
        if (cancelled) return;
        Notifications.setNotificationHandler({
          handleNotification: async () => ({
            shouldShowAlert: false,
            shouldShowBanner: false,
            shouldShowList: false,
            shouldPlaySound: false,
            shouldSetBadge: false,
          }),
        });
        const openFrom = (response: { notification: { request: { content: { data?: unknown } } } } | null) => {
          if (!response) return;
          const data = response.notification.request.content.data;
          // A cloud alert carries no chat: show the list, where the cloud's cards are.
          if (parseCloudPushData(data)) return optsRef.current.handlers.current.openCloud();
          const parsed = parsePushData(data);
          if (!parsed) return;
          pending.current = parsed.chatId;
          pendingDesktop.current = parsed.deviceId;
          optsRef.current.handlers.current.openDesktop(parsed.deviceId);
        };
        const sub = Notifications.addNotificationResponseReceivedListener(openFrom);
        openFrom(Notifications.getLastNotificationResponse());
        remove = () => sub.remove();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      remove();
    };
  }, []);

  return {
    hasPending: () => pending.current != null,
    takeDesktop() {
      const id = pendingDesktop.current;
      pendingDesktop.current = null;
      return id;
    },
    consumePending(chatIds: Set<string>) {
      const id = pending.current;
      if (!id || !chatIds.has(id)) return null;
      pending.current = null;
      return id;
    },
  };
}
