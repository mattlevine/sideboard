import { describe, expect, it } from 'vitest';
import {
  phoneCloudDeployedText,
  phoneCloudHostEntries,
  phoneCloudOwner,
  phoneCloudPendingText,
  phoneCloudRunning,
  phoneCloudSecretLabel,
  phoneMacCloudStatus,
} from '../../../../apps/mobile/phone-cloud-mac.ts';
import { phoneCloudOwnerStore } from '../../../../apps/mobile/phone-cloud-owners.ts';
import { phoneCloudSectionRows, type PhoneCloudNotice } from '../../../../apps/mobile/phone-cloud-view.ts';

/**
 * "Choose a desktop" shows the cloud host inside the row of the Mac that
 * deployed it (docs/system/self-hosted-cloud.md §25.7).
 */

const personal = { deviceId: 'mac-personal', deviceLabel: 'Personal', online: true, expired: false };
const work = { deviceId: 'mac-work', deviceLabel: 'Work', online: true, expired: false };
const macs = [personal, work];
const relayHost = { deviceId: 'cloud-1', deviceLabel: 'matt-cloud', online: true, ownerBound: true };

/** The one host, as the screen builds it from the relay's list and the phone's view. */
function entry(input: { hostOnline?: boolean; enrolled?: boolean; notice?: PhoneCloudNotice | null; listed?: boolean } = {}) {
  const { hostOnline = true, enrolled = true, notice = null, listed = true } = input;
  const view = { deviceId: enrolled || notice ? 'cloud-1' : null, hostLabel: 'matt-cloud', notice, enrollPending: false };
  const rows = phoneCloudSectionRows(listed ? [{ ...relayHost, online: hostOnline }] : [], view);
  return phoneCloudHostEntries(rows, view)[0]!;
}

const up = { connected: true, looked: true, running: false };
const down = { connected: false, looked: true, running: false };

describe('which Mac deployed the cloud host', () => {
  const seen = { deviceId: 'cloud-1', mirrorMacs: ['Personal', 'Personal'] };

  it('is the Mac that named it on its own sidebar, over any name', () => {
    expect(phoneCloudOwner('cloud-1', macs, { 'cloud-1': 'mac-work' }, seen)).toEqual({ mac: work, name: null });
  });

  it('is the paired Mac named by the host’s copy, until a Mac has said', () => {
    expect(phoneCloudOwner('cloud-1', macs, {}, seen)).toEqual({ mac: personal, name: null });
  });

  it('is unknown when no paired Mac, or two, have that name, and says which name', () => {
    expect(phoneCloudOwner('cloud-1', [work], {}, seen)).toEqual({ mac: null, name: 'Personal' });
    expect(phoneCloudOwner('cloud-1', [personal, { ...work, deviceLabel: 'Personal' }], {}, seen)).toEqual({ mac: null, name: 'Personal' });
    expect(phoneCloudDeployedText('Personal')).toBe('Deployed from Personal.');
  });

  it('is unknown for a host this phone has heard nothing of, such as another Mac’s', () => {
    expect(phoneCloudOwner('cloud-2', macs, {}, seen)).toEqual({ mac: null, name: null });
    expect(phoneCloudDeployedText(null)).toBe('This phone can’t tell which Mac deployed it. Open that Mac here once.');
  });

  it('is not handed to a namesake after the Mac that said so was forgotten', () => {
    expect(phoneCloudOwner('cloud-1', macs, { 'cloud-1': 'mac-gone' }, seen)).toEqual({ mac: null, name: 'Personal' });
  });

  it('does not keep a name match: a namesake of an unpaired deploying Mac is not stuck with the host', async () => {
    const saved = new Map<string, string>();
    const storage = { getItem: async (k: string) => saved.get(k) ?? null, setItem: async (k: string, v: string) => void saved.set(k, v) };
    const store = phoneCloudOwnerStore(storage);
    const namesake = { ...personal, deviceLabel: 'MacBook Pro' };
    const deployer = { ...work, deviceLabel: 'MacBook Pro' };
    const copy = { deviceId: 'cloud-1', mirrorMacs: ['MacBook Pro'] };
    // Only the namesake is paired: shown under it, on the name alone, and nothing is written.
    await store.hydrate();
    expect(phoneCloudOwner('cloud-1', [namesake], store.all(), copy)).toEqual({ mac: namesake, name: null });
    expect(saved.size).toBe(0);
    // With the deploying Mac paired too the name settles nothing, until that Mac says so.
    expect(phoneCloudOwner('cloud-1', [namesake, deployer], store.all(), copy)).toEqual({ mac: null, name: 'MacBook Pro' });
    await store.learn('cloud-1', deployer.deviceId);
    expect(phoneCloudOwner('cloud-1', [namesake, deployer], store.all(), copy)).toEqual({ mac: deployer, name: null });
  });

  it('is remembered across launches', async () => {
    const saved = new Map<string, string>();
    const storage = { getItem: async (k: string) => saved.get(k) ?? null, setItem: async (k: string, v: string) => void saved.set(k, v) };
    await phoneCloudOwnerStore(storage).learn('cloud-1', 'mac-personal');
    const later = phoneCloudOwnerStore(storage);
    await later.hydrate();
    expect(later.all()).toEqual({ 'cloud-1': 'mac-personal' });
    await later.learn('cloud-2', 'mac-work');
    expect(later.all()).toEqual({ 'cloud-1': 'mac-personal', 'cloud-2': 'mac-work' });
  });
});

describe('the owner Mac’s row', () => {
  const off = { ...personal, online: false };

  it('Mac on, host up: cloud ready', () => {
    expect(phoneMacCloudStatus(personal, entry(), up)).toEqual({ text: 'Online · cloud ready', on: true });
  });

  it('Mac off, host up: a green dot for the cloud, asleep only when something runs there', () => {
    expect(phoneMacCloudStatus(off, entry(), up)).toEqual({ text: 'Offline · cloud online', on: true });
    expect(phoneMacCloudStatus(off, entry(), { ...up, running: true })).toEqual({ text: 'Asleep · running in your cloud', on: true });
    expect(phoneCloudRunning([{ meta: 'Stopped' }])).toBe(false);
    expect(phoneCloudRunning([{ meta: 'Stopped' }, { meta: 'Working' }])).toBe(true);
  });

  it('host down: says so, and is green only for the Mac itself', () => {
    expect(phoneMacCloudStatus(off, entry({ hostOnline: false }), down)).toEqual({ text: 'Offline · cloud not reachable', on: false });
    expect(phoneMacCloudStatus(personal, entry({ hostOnline: false }), down)).toEqual({ text: 'Online · cloud not reachable', on: true });
    expect(phoneMacCloudStatus(off, entry(), { ...down, looked: false })).toEqual({ text: 'Offline · checking your cloud…', on: false });
  });

  it('host locked: says so, with the relay’s row or without it', () => {
    for (const listed of [true, false]) {
      const locked = entry({ notice: 'locked', listed });
      expect(locked).toMatchObject({ deviceId: 'cloud-1', label: 'matt-cloud', notice: 'locked' });
      expect(phoneMacCloudStatus(off, locked, down)).toEqual({ text: 'Offline · cloud locked', on: false });
      expect(phoneMacCloudStatus(personal, locked, down)).toEqual({ text: 'Online · cloud locked', on: true });
    }
  });

  it('a phone not added yet is told so, never that the cloud is ready', () => {
    expect(phoneMacCloudStatus(off, entry({ enrolled: false }), down)).toEqual({ text: 'Offline · cloud online, this phone not added', on: false });
  });

  it('keeps the Mac’s own status while checking, or when it must be paired again', () => {
    expect(phoneMacCloudStatus({ ...personal, online: null }, entry(), up)).toBeNull();
    expect(phoneMacCloudStatus({ ...off, expired: true }, entry(), up)).toBeNull();
  });
});

describe('the Cloud part', () => {
  it('names a sign-in for what it is', () => {
    expect(phoneCloudSecretLabel({ id: 'signin:claude', name: 'CLAUDE_CODE_OAUTH_TOKEN' })).toBe('Claude sign-in');
    expect(phoneCloudSecretLabel({ id: 'signin:codex', name: 'SIDEBOARD_CODEX_AUTH' })).toBe('ChatGPT sign-in');
    expect(phoneCloudSecretLabel({ id: 'env:1', name: 'OPENAI_API_KEY' })).toBe('OPENAI_API_KEY');
  });

  it('names the Mac to open to finish adding the phone', () => {
    expect(phoneCloudPendingText({ mac: personal, name: null })).toBe('Open Personal on this phone to finish adding it.');
    expect(phoneCloudPendingText({ mac: null, name: 'Studio' })).toBe('Open Studio to finish adding this phone.');
    expect(phoneCloudPendingText({ mac: null, name: null })).toBe('Open the Mac that deployed it to finish adding this phone.');
  });
});
