import { afterEach, describe, expect, it } from 'vitest';
import { dispatchPhoneCloud, setPhoneCloudEnroller, type PhoneCloudReply } from './phone-cloud.js';

const PREFIX = '\u0000sb.phone\n';
const KEY = 'A'.repeat(43);
const REQ = 'ab'.repeat(16);

describe('phone cloud enrollment over the Mac channel', () => {
  afterEach(() => setPhoneCloudEnroller(null));

  it('passes a valid request to the owner Mac and answers with the pinned key', async () => {
    const calls: string[] = [];
    setPhoneCloudEnroller(async (publicKey, label) => {
      calls.push(`${publicKey}:${label}`);
      return { deviceId: 'cloud-x', hostKey: 'B'.repeat(43), bootstrapKey: 'C'.repeat(43), label };
    });
    const replies: PhoneCloudReply[] = [];
    expect(dispatchPhoneCloud(`${PREFIX}${JSON.stringify({ op: 'cloud-enroll', publicKey: KEY, label: 'Pixel', requestId: REQ })}`, (r) => replies.push(r))).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toEqual([`${KEY}:Pixel`]);
    expect(replies).toEqual([{ op: 'cloud-enrolled', requestId: REQ, deviceId: 'cloud-x', hostKey: 'B'.repeat(43), bootstrapKey: 'C'.repeat(43), label: 'Pixel' }]);
  });

  it('refuses a malformed key, and answers plainly on a Mac that is not the owner', () => {
    const replies: PhoneCloudReply[] = [];
    expect(dispatchPhoneCloud(`${PREFIX}${JSON.stringify({ op: 'cloud-enroll', publicKey: 'nope' })}`, (r) => replies.push(r))).toBe(true);
    expect(dispatchPhoneCloud(`${PREFIX}${JSON.stringify({ op: 'cloud-enroll', publicKey: KEY, requestId: REQ })}`, (r) => replies.push(r))).toBe(true);
    expect(replies).toEqual([
      { op: 'error', message: 'invalid cloud enrollment' },
      { op: 'error', message: 'This Mac is not the owner of a cloud host.' },
    ]);
    expect(dispatchPhoneCloud(`${PREFIX}${JSON.stringify({ op: 'list' })}`, () => {})).toBe(false);
    expect(dispatchPhoneCloud('hello', () => {})).toBe(false);
  });
});
