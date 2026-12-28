import AsyncStorage from '@react-native-async-storage/async-storage';
import * as ExpoCrypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { setCloudRandom } from '../../packages/core/src/cloud/keys';
import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { createPhoneCloud, type PhoneCloudView } from './phone-cloud-core';
import { phoneCloudOwnerStore } from './phone-cloud-owners';

export type { PhoneCloudRow, PhoneCloudView } from './phone-cloud-core';

/**
 * This phone's cloud client on the device: phone-cloud-core.ts with
 * AsyncStorage (like the Mac pairings), and the signing key alone in the
 * keychain (expo-secure-store): it signs Lock, revocations and approvals.
 */

setCloudRandom((length) => ExpoCrypto.getRandomBytes(length));

const SECRET_OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

const cloud = createPhoneCloud({
  storage: { getItem: (key) => AsyncStorage.getItem(key), setItem: (key, value) => AsyncStorage.setItem(key, value), removeItem: (key) => AsyncStorage.removeItem(key) },
  secure: {
    getItem: (key) => SecureStore.getItemAsync(key, SECRET_OPTIONS),
    setItem: (key, value) => SecureStore.setItemAsync(key, value, SECRET_OPTIONS),
  },
  randomBytes: (length) => ExpoCrypto.getRandomBytes(length),
  openSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
});

export const phoneCloudOwners = phoneCloudOwnerStore({ getItem: (key) => AsyncStorage.getItem(key), setItem: (key, value) => AsyncStorage.setItem(key, value) });
export const hydratePhoneCloud = cloud.hydrate;
export const phoneCloudReadError = cloud.readError;
export const phoneCloudEnrolledFor = cloud.enrolledFor;
export const phoneCloudView = (): PhoneCloudView => cloud.view();
export const requestCloudEnroll = cloud.requestEnroll;
export const cancelCloudEnroll = cloud.cancelEnroll;
export const dismissCloudOffer = cloud.dismissOffer;
export const pendingCloudEnrollCommand = cloud.pendingEnrollCommand;
export const applyCloudReply = cloud.applyReply;
export const refreshPhoneCloud = cloud.refresh;
export const openPhoneCloudSession = cloud.openSession;
export const closePhoneCloud = cloud.close;
export const forgetPhoneCloud = cloud.forgetPairings;
export const listPhoneCloudSecrets = cloud.secrets;
export const revokeFromPhone = cloud.revoke;
export const revokeNoteFromPhone = cloud.revokeNote;
export const lockFromPhone = cloud.lock;
export const savedCloudChat = cloud.savedChat;
export const readCloudChat = cloud.readChat;
export const readCloudChatPage = cloud.chatPage;
export const readCloudChatExtras = cloud.chatExtras;
export const sendToCloudChat = cloud.sendToChat;
export const stopCloudChat = cloud.stopChat;
export const answerCloudChat = cloud.answerChat;
export const dismissCloudSend = cloud.dismissSend;
export const dismissCloudUnsentMessage = cloud.dismissUnsent;
export const startCloudChat = cloud.startChat;
export const dismissCloudNewChat = cloud.dismissNewChat;
export const cancelCloudNewChat = cloud.cancelNewChat;
export const sawPhoneCloudLive = cloud.sawLive;
export const sawPhoneCloudProjects = cloud.sawProjects;
export const sawPhoneCloudRetired = cloud.sawRetired;
export const phoneAssistants = cloud.assistants;
export const revokeAssistantFromPhone = cloud.revokeAssistant;
export const onPhoneCloudChange = cloud.onChange;
export const onPhoneCloudEnrolled = cloud.onEnrolled;
export const onPhoneCloudCleared = cloud.onCleared;
