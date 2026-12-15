import { describe, expect, it } from 'vitest';
import {
  bootstrapKeyPair,
  checkOwnerProof,
  generateOwnerSecret,
  generateSigningKeyPair,
  ownerProof,
  pairingCode,
  LINE_PREFIX,
  SIGN_DOMAIN,
  signLine,
  signWith,
  verifyLine,
  verifySignature,
} from './keys.js';
import { canonicalJson, utf8 } from './encoding.js';
import {
  computeLogState,
  logHash,
  mergeLogs,
  parseLogEntry,
  signLogEntry,
  signOwnerBound,
  type LogEntry,
} from './revocation-log.js';

function stack() {
  const host = generateSigningKeyPair();
  const owner = generateSigningKeyPair();
  const ownerSecret = generateOwnerSecret();
  let counter = 0;
  const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: host.publicKey, counter: ++counter, time: 1 });
  const ownerSigns = (kind: LogEntry['kind'], target: LogEntry['target']) =>
    signLogEntry(owner.secretKey, { host: host.publicKey, counter: ++counter, kind, target, time: counter });
  const accept = new Set([bootstrapKeyPair(ownerSecret).publicKey]);
  return { host, owner, ownerSecret, bound, ownerSigns, accept };
}

describe('cloud keys', () => {
  it('derives a stable 16-character code from the key bytes', () => {
    const key = generateSigningKeyPair().publicKey;
    const code = pairingCode(key);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(pairingCode(key)).toBe(code);
    expect(pairingCode(generateSigningKeyPair().publicKey)).not.toBe(code);
  });

  it('binds signatures to their domain', () => {
    const key = generateSigningKeyPair();
    const sig = signWith(key.secretKey, SIGN_DOMAIN.attest, utf8('x'));
    expect(verifySignature(key.publicKey, SIGN_DOMAIN.attest, utf8('x'), sig)).toBe(true);
    expect(verifySignature(key.publicKey, SIGN_DOMAIN.log, utf8('x'), sig)).toBe(false);
    expect(verifySignature(key.publicKey, SIGN_DOMAIN.attest, utf8('y'), sig)).toBe(false);
    expect(verifySignature('junk', SIGN_DOMAIN.attest, utf8('x'), sig)).toBe(false);
  });

  it('binds line signatures to their prefix and message', () => {
    const key = generateSigningKeyPair();
    const msg = utf8(canonicalJson({ a: 1 }));
    const sig = signLine(key.secretKey, LINE_PREFIX.approval, msg);
    expect(verifyLine(key.publicKey, LINE_PREFIX.approval, msg, sig)).toBe(true);
    expect(verifyLine(key.publicKey, LINE_PREFIX.evidence, msg, sig)).toBe(false);
    expect(verifyLine(key.publicKey, LINE_PREFIX.approval, utf8(canonicalJson({ a: 2 })), sig)).toBe(false);
    expect(verifyLine(key.publicKey, LINE_PREFIX.approval, msg, 'nope')).toBe(false);
  });

  it('checks the owner proof against the transcript', () => {
    const secret = generateOwnerSecret();
    const transcript = utf8('transcript-hash-bytes-32-long!!!');
    const proof = ownerProof(secret, transcript);
    expect(checkOwnerProof(secret, transcript, proof)).toBe(true);
    expect(checkOwnerProof(generateOwnerSecret(), transcript, proof)).toBe(false);
    expect(checkOwnerProof(secret, utf8('another-transcript-32-bytes-long'), proof)).toBe(false);
  });
});

describe('revocation log', () => {
  it('round-trips and rejects tampering', () => {
    const s = stack();
    const parsed = parseLogEntry(JSON.parse(JSON.stringify(s.bound)));
    expect(parsed?.id).toBe(s.bound.id);
    expect(parseLogEntry({ ...s.bound, time: 99 })).toBeNull();
    expect(parseLogEntry({ ...s.bound, sig: s.bound.sig.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) })).toBeNull();
    expect(parseLogEntry({ ...s.bound, extra: 1, target: { ...s.bound.target, more: 1 } })).toBeNull();
  });

  it('enrolls the owner and owner-added clients', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'Phone' });
    const state = computeLogState([s.bound, add], { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.owner).toBe(s.owner.publicKey);
    expect(state.enrolled).toEqual([s.owner.publicKey, phone.publicKey].sort());
    expect(state.labels[phone.publicKey]).toBe('Phone');
  });

  it('refuses an owner-bound without the bootstrap key the host accepts', () => {
    const s = stack();
    const other = stack();
    const forged = signOwnerBound({
      ownerSecretKey: generateSigningKeyPair().secretKey,
      ownerSecret: other.ownerSecret,
      host: s.host.publicKey,
      counter: 1,
      time: 1,
    });
    const state = computeLogState([forged], { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.owner).toBeNull();
    // Two owners for one host fails closed: nothing counts.
    const both = computeLogState([s.bound, forged], {
      host: s.host.publicKey,
      bootstrapKeys: new Set([...s.accept, bootstrapKeyPair(other.ownerSecret).publicKey]),
    });
    expect(both.ownerConflict).toBe(true);
    expect(both.enrolled).toEqual([]);
  });

  it('ignores entries made for another host', () => {
    const s = stack();
    const other = stack();
    const state = computeLogState([s.bound, other.bound], { host: s.host.publicKey, bootstrapKeys: new Set([...s.accept, ...other.accept]) });
    expect(state.owner).toBe(s.owner.publicKey);
    expect(state.rejected.some((r) => r.reason === 'other host')).toBe(true);
  });

  it('only the owner adds clients', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const stranger = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'Phone' });
    const sneaky = signLogEntry(phone.secretKey, {
      host: s.host.publicKey,
      counter: 1,
      kind: 'add-client',
      target: { client: stranger.publicKey, label: 'x' },
      time: 1,
    });
    const state = computeLogState([s.bound, add, sneaky], { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.enrolled).not.toContain(stranger.publicKey);
    expect(state.rejected.find((r) => r.id === sneaky.id)?.reason).toBe('only the owner adds clients');
  });

  it('a replayed older copy cannot bring a removed client back (check 16, log level)', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'Phone' });
    const remove = s.ownerSigns('remove-client', { client: phone.publicKey, upTo: 0, ids: [] });
    const current = [s.bound, add, remove];
    const older = [s.bound, add];
    const state = computeLogState(mergeLogs(current, older), { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.enrolled).toEqual([s.owner.publicKey]);
    expect(state.removed).toEqual([phone.publicKey]);
  });

  it("a removed phone's later entries do not count, even backdated (check 24, log level)", () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'A' });
    const phoneSigns = (counter: number, kind: LogEntry['kind'], target: LogEntry['target']) =>
      signLogEntry(phone.secretKey, { host: s.host.publicKey, counter, kind, target, time: counter });
    const revokeK = phoneSigns(1, 'revoke-secret', { secret: 'K', version: 1 });
    const remove = s.ownerSigns('remove-client', { client: phone.publicKey, upTo: 1, ids: [revokeK.id] });
    const later = [
      phoneSigns(2, 'revoke-secret', { secret: 'J', version: 1 }),
      phoneSigns(3, 'lock', {}),
      phoneSigns(4, 'add-client', { client: generateSigningKeyPair().publicKey, label: 'x' }),
      // A counter at or below the cut that the owner never merged is still refused.
      phoneSigns(1, 'lock', {}),
    ];
    const state = computeLogState([s.bound, add, revokeK, remove, ...later], {
      host: s.host.publicKey,
      bootstrapKeys: s.accept,
    });
    expect(state.revoked).toEqual(['K@1']);
    expect(state.locked).toBe(false);
    for (const entry of later) expect(state.rejected.find((r) => r.id === entry.id)?.reason).toBe('device removed');
  });

  it('revoke-connector targets {grantId}, as frozen in §19.1 R3; {grant} is not that shape (check 31, log level)', () => {
    const s = stack();
    const entry = s.ownerSigns('revoke-connector', { grantId: 'g-1' });
    expect(parseLogEntry(entry)?.target).toEqual({ grantId: 'g-1' });
    expect(() => s.ownerSigns('revoke-connector', { grant: 'g-1' } as never)).toThrow();
    expect(computeLogState([s.bound, entry], { host: s.host.publicKey, bootstrapKeys: s.accept }).revokedConnectors).toEqual(['g-1']);
  });

  it('canonical JSON carries integers only, and an unknown kind with a float target does not parse', () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow('non-integer');
    expect(() => canonicalJson(2 ** 53)).toThrow('non-integer');
    expect(canonicalJson({ b: [1, -2], a: 0 })).toBe('{"a":0,"b":[1,-2]}');
    const s = stack();
    expect(() => s.ownerSigns('pause-assistants', { until: 1.5 })).toThrow();
  });

  it('revoke-connector is a revocation: from any enrolled client, never undone by a stale removal once applied (check 31, log level)', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'P' });
    const phoneSigns = (counter: number, kind: LogEntry['kind'], target: LogEntry['target']) =>
      signLogEntry(phone.secretKey, { host: s.host.publicKey, counter, kind, target, time: counter });
    const cut = phoneSigns(1, 'revoke-connector', { grantId: 'claude-ai-1' });
    const future = phoneSigns(2, 'pause-assistants', { until: 5 });
    // A stale removal that never merged them.
    const remove = s.ownerSigns('remove-client', { client: phone.publicKey, upTo: 0, ids: [] });
    const opts = { host: s.host.publicKey, bootstrapKeys: s.accept };
    expect(computeLogState([s.bound, add, cut, future], opts).revokedConnectors).toEqual(['claude-ai-1']);
    expect(computeLogState([s.bound, add, cut, future, remove], opts).revokedConnectors).toEqual([]);
    const applied = computeLogState([s.bound, add, cut, future, remove], { ...opts, applied: new Set([cut.id, future.id]) });
    expect(applied.revokedConnectors).toEqual(['claude-ai-1']);
    // An unknown kind is never treated as a revocation, applied or not.
    expect(applied.valid.has(future.id)).toBe(false);
    expect(parseLogEntry({ ...future, kind: 'Bad Kind' })).toBeNull();
  });

  it('a client may remove itself; its earlier revocations stay', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'A' });
    const revoke = signLogEntry(phone.secretKey, {
      host: s.host.publicKey,
      counter: 1,
      kind: 'revoke-secret',
      target: { secret: 'K', version: 2 },
      time: 1,
    });
    const leave = signLogEntry(phone.secretKey, {
      host: s.host.publicKey,
      counter: 2,
      kind: 'remove-client',
      target: { client: phone.publicKey, upTo: 1, ids: [revoke.id] },
      time: 2,
    });
    const state = computeLogState([s.bound, add, revoke, leave], { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.enrolled).toEqual([s.owner.publicKey]);
    expect(state.revoked).toEqual(['K@2']);
  });

  it('concurrent Mac and phone changes merge in either order (check 21, log level)', () => {
    const s = stack();
    const phoneA = generateSigningKeyPair();
    const phoneB = generateSigningKeyPair();
    const addA = s.ownerSigns('add-client', { client: phoneA.publicKey, label: 'A' });
    const base = [s.bound, addA];
    // Mac offline: adds B.
    const addB = s.ownerSigns('add-client', { client: phoneB.publicKey, label: 'B' });
    // Phone A offline: revokes K, then removes itself.
    const revokeK = signLogEntry(phoneA.secretKey, { host: s.host.publicKey, counter: 1, kind: 'revoke-secret', target: { secret: 'K', version: 1 }, time: 5 });
    const leaveA = signLogEntry(phoneA.secretKey, {
      host: s.host.publicKey,
      counter: 2,
      kind: 'remove-client',
      target: { client: phoneA.publicKey, upTo: 1, ids: [revokeK.id] },
      time: 6,
    });
    const mac = [...base, addB];
    const phone = [...base, revokeK, leaveA];
    for (const merged of [mergeLogs(mac, phone), mergeLogs(phone, mac)]) {
      const state = computeLogState(merged, { host: s.host.publicKey, bootstrapKeys: s.accept });
      expect(state.revoked).toEqual(['K@1']);
      expect(state.enrolled).toContain(phoneB.publicKey);
      expect(state.enrolled).not.toContain(phoneA.publicKey);
      expect(logHash(merged)).toBe(logHash(mergeLogs(phone, mac)));
    }
  });

  it('lock is final and any enrolled client may lock', () => {
    const s = stack();
    const phone = generateSigningKeyPair();
    const add = s.ownerSigns('add-client', { client: phone.publicKey, label: 'P' });
    const lock = signLogEntry(phone.secretKey, { host: s.host.publicKey, counter: 1, kind: 'lock', target: {}, time: 9 });
    const state = computeLogState([s.bound, add, lock], { host: s.host.publicKey, bootstrapKeys: s.accept });
    expect(state.locked).toBe(true);
    expect(state.lockIds).toEqual([lock.id]);
    const stranger = generateSigningKeyPair();
    const fake = signLogEntry(stranger.secretKey, { host: s.host.publicKey, counter: 1, kind: 'lock', target: {}, time: 9 });
    expect(computeLogState([s.bound, fake], { host: s.host.publicKey, bootstrapKeys: s.accept }).locked).toBe(false);
  });

  it('owner-bound co-signature covers the host and the owner', () => {
    const s = stack();
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    const swapped = signLogEntry(generateSigningKeyPair().secretKey, {
      host: s.host.publicKey,
      counter: 1,
      kind: 'owner-bound',
      target: s.bound.target,
      time: 1,
    });
    expect(computeLogState([swapped], { host: s.host.publicKey, bootstrapKeys: s.accept }).owner).toBeNull();
  });
});
