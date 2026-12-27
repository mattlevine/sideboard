import { replayOutbox } from './client-outbox.js';
import type { CloudClient } from './cloud-client.js';

/**
 * The reconnect order (§19.1 R1): handshake with capabilities; log merge;
 * attest if in hold; audit; journal; and only then the outbox.
 */
async function resumeOnce(client: CloudClient): Promise<void> {
  await client.reattach();
  await client.flushOutbox();
  if (!client.role) await client.openSession();
  await client.sync();
  if (client.hold) await client.attest();
  await client.continueAudit();
  if (client.restricted) return;
  if (client.features?.journal) await client.catchUp();
  await replayOutbox(client);
}

/**
 * Resume, and resume again if the host came back while that ran: the session it
 * made went with the old host, and the new host's notice only joined this run.
 * No other notice comes, and the last steps can end with no error to retry on.
 */
export async function resumeUntilCurrent(client: CloudClient): Promise<void> {
  for (;;) {
    const seen = client.hostArrivals;
    const failed = await resumeOnce(client).then(
      () => null,
      (err: unknown) => ({ err }),
    );
    // A closed client is not `hostOnline`, so it is never dialled again from here.
    if (seen !== client.hostArrivals && !client.role && client.hostOnline) continue;
    if (failed) throw failed.err;
    return;
  }
}
