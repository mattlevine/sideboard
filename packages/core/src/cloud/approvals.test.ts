import { describe, expect, it } from 'vitest';
import {
  APPROVAL_KINDS,
  MAX_APPROVAL_TTL_MS,
  approvalAskOf,
  approvalMessage,
  checkApproval,
  makeApproval,
  parseApproval,
  parseApprovalAsk,
  parseSignedApproval,
  signApproval,
  signAuditContinue,
  verifyApproval,
  verifyAuditContinue,
  type ApprovalAsk,
  type ApprovalCheckContext,
  type ApprovalDecision,
  type ApprovalFields,
  type ApprovalKind,
  type ApprovalPayload,
  type AuditContinueBody,
  type SignedApproval,
} from './approvals.js';
import { canonicalJson, sha256B64url, toB64url, utf8 } from './encoding.js';
import {
  bootstrapKeyPair,
  cloudRandomBytes,
  generateOwnerSecret,
  generateSigningKeyPair,
  LINE_PREFIX,
  signLine,
  verifyLine,
} from './keys.js';
import { computeLogState, signLogEntry, signOwnerBound, type LogEntry } from './revocation-log.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const h = (text: string) => sha256B64url(utf8(text));
const randomId = (bytes = 32) => toB64url(cloudRandomBytes(bytes));

/** A stack with an owner and an enrolled phone, as in revocation-log.test.ts. */
function world() {
  const host = generateSigningKeyPair();
  const owner = generateSigningKeyPair();
  const phone = generateSigningKeyPair();
  const ownerSecret = generateOwnerSecret();
  let counter = 0;
  const bound = signOwnerBound({ ownerSecretKey: owner.secretKey, ownerSecret, host: host.publicKey, counter: ++counter, time: 1 });
  const ownerSigns = (kind: LogEntry['kind'], target: LogEntry['target']) =>
    signLogEntry(owner.secretKey, { host: host.publicKey, counter: ++counter, kind, target, time: counter });
  const opts = { host: host.publicKey, bootstrapKeys: new Set([bootstrapKeyPair(ownerSecret).publicKey]) };
  const add = ownerSigns('add-client', { client: phone.publicKey, label: 'Phone' });
  const state = computeLogState([bound, add], opts);
  return { host, owner, phone, bound, add, ownerSigns, opts, state, boot: randomId() };
}
type World = ReturnType<typeof world>;

/** One valid ask per kind, and a different valid value for every field. */
const ASKS: { [K in ApprovalKind]: { ask: ApprovalAsk<K>; alt: ApprovalFields[K] } } = {
  'connector-consent': {
    ask: {
      kind: 'connector-consent',
      askId: 'ask-1',
      authRequestId: 'authreq-1',
      clientId: 'https://claude.ai/oauth/mcp-client-metadata',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: h('verifier'),
      resource: 'https://cloud.example.dev/mcp',
      scopes: ['cloud:read', 'cloud:write'],
      projects: ['proj-a', 'proj-b'],
      shortCode: 'K7QX-42',
    },
    alt: {
      authRequestId: 'authreq-2',
      clientId: 'https://evil.example/client',
      redirectUri: 'https://evil.example/cb',
      codeChallenge: h('other-verifier'),
      resource: 'https://other.example.dev/mcp',
      scopes: ['cloud:read', 'cloud:admin'],
      projects: ['proj-a', 'proj-c'],
      shortCode: 'K7QX-43',
    },
  },
  merge: {
    ask: { kind: 'merge', askId: 'ask-2', repo: 'acme/app', pr: 42, base: 'main', headSha: 'a'.repeat(40), method: 'squash', workspace: 'ws-1' },
    alt: { repo: 'acme/other', pr: 43, base: 'release', headSha: 'b'.repeat(40), method: 'merge', workspace: 'ws-2' },
  },
  post: {
    ask: { kind: 'post', askId: 'ask-3', draftId: 'draft-1', textSha256: h('hello'), imageSha256s: [h('img1'), h('img2')], account: '@sideboard_build' },
    alt: { draftId: 'draft-2', textSha256: h('goodbye'), imageSha256s: [h('img2'), h('img1')], account: '@someone_else' },
  },
  upload: {
    ask: { kind: 'upload', askId: 'ask-4', draftId: 'draft-1', repo: 'acme/app', pr: 7, captionSha256: h('caption'), imageSha256s: [h('shot')] },
    alt: { draftId: 'draft-9', repo: 'acme/fork', pr: 8, captionSha256: h('other caption'), imageSha256s: [h('shot'), h('extra')] },
  },
  archive: {
    ask: { kind: 'archive', askId: 'ask-5', workspaceId: 'ws-1', machineId: '3d8d9e1b5e7089', volumeId: 'vol_abc123' },
    alt: { workspaceId: 'ws-2', machineId: '3d8d9e1b5e7090', volumeId: 'vol_def456' },
  },
  'mcp-write': {
    ask: { kind: 'mcp-write', askId: 'ask-6', serverId: 'github', tool: 'create_issue', argsSha256: h('{"title":"x"}'), workspace: 'ws-1', launch: 'launch-1' },
    alt: { serverId: 'linear', tool: 'delete_issue', argsSha256: h('{"title":"y"}'), workspace: 'ws-2', launch: 'launch-2' },
  },
  'turn-ask': {
    ask: { kind: 'turn-ask', askId: 'q_1', workspace: 'ws-1', chat: 'main', askSha256: h('ask'), answerSha256: h('answer') },
    alt: { workspace: 'ws-2', chat: 'other', askSha256: h('another ask'), answerSha256: h('another answer') },
  },
};

function answer(w: World, ask: ApprovalAsk, decision: ApprovalDecision = 'allow', secretKey = w.phone.secretKey): SignedApproval {
  return signApproval(secretKey, makeApproval({ ask, host: w.host.publicKey, boot: w.boot, decision, now: NOW }));
}

function ctx(w: World, pending: ApprovalAsk, extra: Partial<ApprovalCheckContext> = {}): ApprovalCheckContext {
  return { state: w.state, host: w.host.publicKey, boot: w.boot, now: NOW + MIN, nonceUsed: () => false, pending, ...extra };
}

/** Re-sign a payload as given (bypassing makeApproval), so only the owner's check can catch it. */
function signedWith(w: World, payload: Record<string, unknown>): SignedApproval {
  return signApproval(w.phone.secretKey, payload as ApprovalPayload);
}

function tamper(signed: SignedApproval, field: string, value: unknown): unknown {
  return { ...signed, payload: { ...signed.payload, [field]: value } };
}

describe.each(APPROVAL_KINDS)('approval payload %s', (kind) => {
  const { ask, alt } = ASKS[kind];
  const fields = Object.keys(alt) as string[];

  it('a payload signed by an enrolled key verifies (check 30)', () => {
    const w = world();
    const signed = answer(w, ask);
    const result = checkApproval(JSON.parse(JSON.stringify(signed)), ctx(w, ask));
    expect(result).toMatchObject({ ok: true, decision: 'allow', signer: w.phone.publicKey });
    expect(verifyLine(signed.signer, LINE_PREFIX.approval, utf8(canonicalJson(signed.payload)), signed.sig)).toBe(true);
    // The owner's own enrolled key verifies too.
    expect(checkApproval(answer(w, ask, 'allow', w.owner.secretKey), ctx(w, ask)).ok).toBe(true);
  });

  it('changing any one field after signing fails the signature (check 30)', () => {
    const w = world();
    const signed = answer(w, ask);
    for (const field of fields) {
      const value = (alt as Record<string, unknown>)[field];
      expect(checkApproval(tamper(signed, field, value), ctx(w, ask)), field).toEqual({ ok: false, reason: 'bad-signature' });
      // Even when the pending ask agrees with the tampered value.
      const moved = { ...ask, [field]: value } as ApprovalAsk;
      expect(checkApproval(tamper(signed, field, value), ctx(w, moved)).ok, field).toBe(false);
    }
    expect(checkApproval(tamper(signed, 'askId', 'ask-other'), ctx(w, ask))).toEqual({ ok: false, reason: 'bad-signature' });
    expect(checkApproval(tamper(signed, 'host', generateSigningKeyPair().publicKey), ctx(w, ask)).ok).toBe(false);
    expect(checkApproval(tamper(signed, 'boot', randomId()), ctx(w, ask)).ok).toBe(false);
    expect(checkApproval(tamper(signed, 'expiresAt', signed.payload.expiresAt + 1), ctx(w, ask)).ok).toBe(false);
    expect(checkApproval(tamper(signed, 'nonce', randomId(16)), ctx(w, ask)).ok).toBe(false);
    expect(checkApproval(tamper(signed, 'decision', 'deny'), ctx(w, ask)).ok).toBe(false);
  });

  it('an honest answer to a different ask does not match the pending one (check 30)', () => {
    const w = world();
    for (const field of [...fields, 'askId']) {
      const value = field === 'askId' ? 'ask-other' : (alt as Record<string, unknown>)[field];
      const signed = answer(w, { ...ask, [field]: value } as ApprovalAsk);
      expect(checkApproval(signed, ctx(w, ask)), field).toEqual({ ok: false, reason: 'ask-mismatch' });
    }
  });

  it('another host, another boot, or a payload on its way to one fails (check 30)', () => {
    const w = world();
    const otherHost = answer({ ...w, host: generateSigningKeyPair() }, ask);
    expect(checkApproval(otherHost, ctx(w, ask))).toEqual({ ok: false, reason: 'other-host' });
    const otherBoot = answer({ ...w, boot: randomId() }, ask);
    expect(checkApproval(otherBoot, ctx(w, ask))).toEqual({ ok: false, reason: 'other-boot' });
    // A host checking against the wrong log state refuses rather than trusting it.
    const foreign = world();
    expect(checkApproval(answer(w, ask), ctx(w, ask, { state: foreign.state }))).toEqual({ ok: false, reason: 'other-host' });
  });

  it('expired, too-long expiry and reused nonce fail (check 30)', () => {
    const w = world();
    const signed = answer(w, ask);
    expect(checkApproval(signed, ctx(w, ask, { now: signed.payload.expiresAt }))).toEqual({ ok: false, reason: 'expired' });
    expect(checkApproval(signed, ctx(w, ask, { now: NOW + 11 * MIN }))).toEqual({ ok: false, reason: 'expired' });
    const far = signedWith(w, { ...signed.payload, expiresAt: NOW + 11 * MIN });
    expect(checkApproval(far, ctx(w, ask, { now: NOW }))).toEqual({ ok: false, reason: 'expiry-too-far' });
    const day = signedWith(w, { ...signed.payload, expiresAt: NOW + 24 * 60 * MIN });
    expect(checkApproval(day, ctx(w, ask, { now: NOW }))).toEqual({ ok: false, reason: 'expiry-too-far' });
    const used = new Set([signed.payload.nonce]);
    expect(checkApproval(signed, ctx(w, ask, { nonceUsed: (n) => used.has(n) }))).toEqual({ ok: false, reason: 'nonce-used' });
    // A fresh answer to the same ask carries a new nonce and passes.
    expect(checkApproval(answer(w, ask), ctx(w, ask, { nonceUsed: (n) => used.has(n) })).ok).toBe(true);
  });

  it('a removed or never-enrolled signer fails (check 30)', () => {
    const w = world();
    const signed = answer(w, ask);
    const remove = w.ownerSigns('remove-client', { client: w.phone.publicKey, upTo: 0, ids: [] });
    const after = computeLogState([w.bound, w.add, remove], w.opts);
    expect(after.removed).toContain(w.phone.publicKey);
    expect(checkApproval(signed, ctx(w, ask, { state: after }))).toEqual({ ok: false, reason: 'signer-not-enrolled' });
    expect(checkApproval(answer(w, ask), ctx(w, ask, { state: after }))).toEqual({ ok: false, reason: 'signer-not-enrolled' });
    const stranger = generateSigningKeyPair();
    expect(checkApproval(answer(w, ask, 'allow', stranger.secretKey), ctx(w, ask))).toEqual({ ok: false, reason: 'signer-not-enrolled' });
    // Swapping in an enrolled signer's key breaks the signature.
    const claimed = { ...answer(w, ask, 'allow', stranger.secretKey), signer: w.phone.publicKey };
    expect(checkApproval(claimed, ctx(w, ask))).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('deny verifies as deny and can never verify as allow (check 30)', () => {
    const w = world();
    const deny = answer(w, ask, 'deny');
    expect(checkApproval(deny, ctx(w, ask))).toMatchObject({ ok: true, decision: 'deny' });
    const flipped = tamper(deny, 'decision', 'allow');
    expect(checkApproval(flipped, ctx(w, ask))).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyApproval(flipped)).toBeNull();
    // The deny signature over any message that says allow fails.
    const asAllow = approvalMessage({ ...deny.payload, decision: 'allow' } as ApprovalPayload);
    expect(verifyLine(w.phone.publicKey, LINE_PREFIX.approval, asAllow, deny.sig)).toBe(false);
    // No other shape smuggles a second decision in.
    expect(checkApproval({ ...deny, decision: 'allow' }, ctx(w, ask))).toEqual({ ok: false, reason: 'malformed' });
    expect(checkApproval(tamper(deny, 'decision', 'ALLOW'), ctx(w, ask))).toEqual({ ok: false, reason: 'malformed' });
    expect(checkApproval(tamper(deny, 'decision', true), ctx(w, ask))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('parsing is strict: missing, extra and mistyped fields are refused (check 30)', () => {
    const w = world();
    const signed = answer(w, ask);
    const payload = signed.payload as Record<string, unknown>;
    expect(parseApproval(payload)).toEqual(payload);
    for (const key of Object.keys(payload)) {
      const { [key]: _drop, ...missing } = payload;
      expect(parseApproval(missing), `missing ${key}`).toBeNull();
      expect(parseApproval({ ...payload, [key]: { nested: 1 } }), `object ${key}`).toBeNull();
      expect(parseApproval({ ...payload, [key]: null }), `null ${key}`).toBeNull();
    }
    expect(parseApproval({ ...payload, extra: 1 })).toBeNull();
    expect(parseApproval({ ...payload, v: 2 })).toBeNull();
    expect(parseApproval({ ...payload, kind: 'launch-missiles' })).toBeNull();
    expect(parseApproval({ ...payload, expiresAt: NOW + 0.5 })).toBeNull();
    expect(parseApprovalAsk({ ...ask, extra: 1 })).toBeNull();
    expect(parseApprovalAsk(ask)).toEqual(ask);
    expect(parseSignedApproval({ ...signed, extra: 1 })).toBeNull();
    expect(checkApproval(null, ctx(w, ask))).toEqual({ ok: false, reason: 'malformed' });
    expect(checkApproval(signed, ctx(w, { ...ask, extra: 1 } as unknown as ApprovalAsk))).toEqual({ ok: false, reason: 'bad-pending' });
    expect(approvalAskOf(signed.payload)).toEqual(ask);
  });
});

describe('approval field rules', () => {
  const w = world();
  const base = (kind: ApprovalKind) =>
    makeApproval({ ask: ASKS[kind].ask, host: w.host.publicKey, boot: w.boot, decision: 'allow', now: NOW }) as Record<string, unknown>;

  it('nonce is 128-bit base64url in its one canonical spelling (check 30)', () => {
    const p = base('merge');
    expect(p.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(base('merge').nonce).not.toBe(p.nonce);
    expect(parseApproval({ ...p, nonce: randomId(15) })).toBeNull();
    expect(parseApproval({ ...p, nonce: randomId(17) })).toBeNull();
    expect(parseApproval({ ...p, nonce: `${(p.nonce as string).slice(0, 21)}+` })).toBeNull();
    // 22 chars hold 132 bits; the last char's spare bits must be zero.
    const raw = toB64url(new Uint8Array(16));
    expect(parseApproval({ ...p, nonce: raw })).not.toBeNull();
    expect(parseApproval({ ...p, nonce: `${raw.slice(0, 21)}B` })).toBeNull();
    expect(parseApproval({ ...p, host: 'not-a-key', nonce: raw })).toBeNull();
  });

  it('field formats are enforced per kind (check 30)', () => {
    const consent = base('connector-consent');
    expect(parseApproval({ ...consent, scopes: ['cloud:read', 'cloud:read'] })).toBeNull();
    expect(parseApproval({ ...consent, projects: ['a', 'a'] })).toBeNull();
    expect(parseApproval({ ...consent, scopes: ['has space'] })).toBeNull();
    expect(parseApproval({ ...consent, scopes: 'cloud:read' })).toBeNull();
    expect(parseApproval({ ...consent, scopes: [] })).not.toBeNull();
    expect(parseApproval({ ...consent, scopes: [, 'x'] })).toBeNull();
    expect(parseApproval({ ...consent, shortCode: 'abc' })).toBeNull();
    expect(parseApproval({ ...consent, redirectUri: 'https://a.example/ cb' })).toBeNull();
    expect(parseApproval({ ...consent, codeChallenge: 'short' })).toBeNull();
    const merge = base('merge');
    expect(parseApproval({ ...merge, pr: '42' })).toBeNull();
    expect(parseApproval({ ...merge, pr: 0 })).toBeNull();
    expect(parseApproval({ ...merge, method: 'force' })).toBeNull();
    expect(parseApproval({ ...merge, headSha: 'A'.repeat(40) })).toBeNull();
    expect(parseApproval({ ...merge, headSha: 'a'.repeat(64) })).not.toBeNull();
    expect(parseApproval({ ...merge, repo: 'no-slash' })).toBeNull();
    const post = base('post');
    expect(parseApproval({ ...post, imageSha256s: [] })).not.toBeNull();
    expect(parseApproval({ ...post, textSha256: 'a'.repeat(64) })).toBeNull();
    expect(parseApproval({ ...post, imageSha256s: Array.from({ length: 17 }, (_, i) => h(`${i}`)) })).toBeNull();
    expect(parseApproval({ ...base('upload'), imageSha256s: [] })).toBeNull();
    expect(parseApproval({ ...base('archive'), volumeId: '' })).toBeNull();
    expect(parseApproval({ ...base('mcp-write'), tool: 'bad tool' })).toBeNull();
  });

  it('array order is part of the answer (check 30)', () => {
    const { ask } = ASKS['connector-consent'];
    const reordered = answer(w, { ...ask, scopes: [...ask.scopes].reverse() });
    expect(checkApproval(reordered, ctx(w, ask))).toEqual({ ok: false, reason: 'ask-mismatch' });
  });

  it('makeApproval bounds the expiry at 10 minutes (check 30)', () => {
    const p = base('archive');
    expect(p.expiresAt).toBe(NOW + MAX_APPROVAL_TTL_MS);
    const short = makeApproval({ ask: ASKS.archive.ask, host: w.host.publicKey, boot: w.boot, decision: 'deny', now: NOW, ttlMs: MIN });
    expect(short.expiresAt).toBe(NOW + MIN);
    const make = (ttlMs: number) => () =>
      makeApproval({ ask: ASKS.archive.ask, host: w.host.publicKey, boot: w.boot, decision: 'allow', now: NOW, ttlMs });
    expect(make(MAX_APPROVAL_TTL_MS + 1)).toThrow();
    expect(make(0)).toThrow();
    expect(() => makeApproval({ ask: { ...ASKS.archive.ask, extra: 1 } as ApprovalAsk, host: w.host.publicKey, boot: w.boot, decision: 'allow', now: NOW })).toThrow();
    expect(() => signApproval(w.phone.secretKey, { ...p, v: 2 } as unknown as ApprovalPayload)).toThrow();
  });

  it('signatures are domain-separated and canonical (check 30)', () => {
    const signed = answer(w, ASKS.merge.ask);
    const msg = approvalMessage(signed.payload);
    expect(verifyLine(w.phone.publicKey, LINE_PREFIX.evidence, msg, signed.sig)).toBe(false);
    // An evidence-domain signature over the same bytes is not an approval.
    const evidence = { ...signed, sig: signLine(w.phone.secretKey, LINE_PREFIX.evidence, msg) };
    expect(checkApproval(evidence, ctx(w, ASKS.merge.ask))).toEqual({ ok: false, reason: 'bad-signature' });
    expect(checkApproval({ ...signed, sig: `${signed.sig}A` }, ctx(w, ASKS.merge.ask))).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('audit-continue acknowledgement (check 30)', () => {
  const w = world();
  const body: AuditContinueBody = {
    kind: 'audit-continue',
    host: w.host.publicKey,
    boot: w.boot,
    reason: 'diverged',
    clientHead: { seq: 12, hash: h('client-12') },
    hostHead: { seq: 14, hash: h('host-14') },
    at: NOW,
  };

  it('signs and verifies with the device key (check 30)', () => {
    const signed = signAuditContinue(w.phone.secretKey, body);
    expect(signed.signer).toBe(w.phone.publicKey);
    expect(verifyAuditContinue(w.phone.publicKey, JSON.parse(JSON.stringify(signed)))).toEqual({ ok: true, body });
    for (const reason of ['shorter', 'corrupt'] as const) {
      expect(verifyAuditContinue(w.phone.publicKey, signAuditContinue(w.phone.secretKey, { ...body, reason })).ok).toBe(true);
    }
    expect(verifyAuditContinue(w.owner.publicKey, signed)).toEqual({ ok: false, reason: 'wrong-signer' });
  });

  it('any tampered field fails the signature (check 30)', () => {
    const signed = signAuditContinue(w.phone.secretKey, body);
    const changes: Array<[keyof AuditContinueBody, unknown]> = [
      ['host', generateSigningKeyPair().publicKey],
      ['boot', randomId()],
      ['reason', 'shorter'],
      ['clientHead', { seq: 11, hash: h('client-12') }],
      ['clientHead', { seq: 12, hash: h('client-x') }],
      ['hostHead', { seq: 15, hash: h('host-14') }],
      ['hostHead', { seq: 14, hash: h('host-x') }],
      ['at', NOW + 1],
    ];
    for (const [key, value] of changes) {
      const tampered = { ...signed, body: { ...signed.body, [key]: value } };
      expect(verifyAuditContinue(w.phone.publicKey, tampered), key).toEqual({ ok: false, reason: 'bad-signature' });
    }
    const forged = { ...signAuditContinue(generateSigningKeyPair().secretKey, body), signer: w.phone.publicKey };
    expect(verifyAuditContinue(w.phone.publicKey, forged)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('parsing is strict (check 30)', () => {
    const signed = signAuditContinue(w.phone.secretKey, body);
    const bad: unknown[] = [
      { ...body, extra: 1 },
      { ...body, kind: 'merge' },
      { ...body, reason: 'whatever' },
      { ...body, clientHead: null },
      { ...body, hostHead: { seq: 0, hash: h('x') } },
      { ...body, hostHead: { seq: 1, hash: h('x'), extra: 1 } },
      { ...body, clientHead: { seq: 1, hash: 'short' } },
      { ...body, at: '1' },
    ];
    for (const raw of bad) {
      expect(() => signAuditContinue(w.phone.secretKey, raw as AuditContinueBody)).toThrow();
      expect(verifyAuditContinue(w.phone.publicKey, { ...signed, body: raw }).ok).toBe(false);
    }
    const { at: _at, ...missing } = body;
    expect(verifyAuditContinue(w.phone.publicKey, { ...signed, body: missing })).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyAuditContinue(w.phone.publicKey, { ...signed, extra: 1 })).toEqual({ ok: false, reason: 'malformed' });
  });

  it('an acknowledgement never passes as an approval, nor the reverse (check 30)', () => {
    const ack = signAuditContinue(w.phone.secretKey, body);
    const asApproval = { payload: ack.body, signer: ack.signer, sig: ack.sig };
    expect(checkApproval(asApproval, ctx(w, ASKS.merge.ask))).toEqual({ ok: false, reason: 'malformed' });
    const approval = answer(w, ASKS.merge.ask);
    expect(verifyAuditContinue(w.phone.publicKey, { body: approval.payload, signer: approval.signer, sig: approval.sig }).ok).toBe(false);
    expect(verifyAuditContinue(w.phone.publicKey, { body, signer: approval.signer, sig: approval.sig })).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });
});
