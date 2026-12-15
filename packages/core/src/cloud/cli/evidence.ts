import { WebSocket } from 'ws';
import { evidenceSigningBytes, normalizeRelayOrigin } from '../../relay/cloud-evidence.js';
import { LINE_PREFIX, signLine, type SigningKeyPair } from '../keys.js';

/**
 * The relay's copies of a cloud host's revocation log and ledger, live or
 * tombstoned (docs/system/self-hosted-cloud.md §5.1 item 9, §19.1 R7), as
 * `deploy --recover` reads them: on one fresh connection, step 1 with this
 * Mac's account credential, step 2 signed by its enrolled key over the
 * account the relay named and this relay's origin. The relay never
 * interprets the copies; the caller verifies them.
 */

export type RelayEvidence = { status: 'live' | 'tombstoned'; log: unknown[]; ledger: string | null; forgottenAt?: number };

export async function readRelayEvidence(input: {
  relayUrl: string;
  relayOrigin: string;
  deviceId: string;
  accountToken: string;
  key: SigningKeyPair;
  timeoutMs?: number;
}): Promise<RelayEvidence | { error: string }> {
  const ws = new WebSocket(input.relayUrl);
  const next = (type: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`relay did not answer ${type}`)), input.timeoutMs ?? 10_000);
      const onMessage = (data: unknown) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type !== type) return;
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(msg);
      };
      ws.on('message', onMessage);
    });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'cloud_evidence_challenge', deviceId: input.deviceId, credential: { accountToken: input.accountToken } }));
    const issued = await next('cloud_evidence_challenge');
    if (typeof issued.challenge !== 'string' || typeof issued.accountId !== 'string') return { error: String(issued.error ?? 'no challenge') };
    const bytes = evidenceSigningBytes({ deviceId: input.deviceId, relayOrigin: normalizeRelayOrigin(input.relayOrigin), accountId: issued.accountId, challenge: issued.challenge, keyId: input.key.publicKey });
    ws.send(JSON.stringify({ type: 'cloud_evidence', deviceId: input.deviceId, challenge: issued.challenge, keyId: input.key.publicKey, sig: signLine(input.key.secretKey, LINE_PREFIX.evidence, bytes) }));
    const reply = await next('cloud_evidence');
    if (reply.error) return { error: String(reply.error) };
    return {
      status: reply.status === 'tombstoned' ? 'tombstoned' : 'live',
      log: Array.isArray(reply.log) ? reply.log : [],
      ledger: typeof reply.ledger === 'string' ? reply.ledger : reply.ledger ? JSON.stringify(reply.ledger) : null,
      ...(typeof reply.forgottenAt === 'number' ? { forgottenAt: reply.forgottenAt } : {}),
    };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    ws.close();
  }
}
