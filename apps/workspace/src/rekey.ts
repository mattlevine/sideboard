import { rekey } from '@sideboard-ai/core';

/**
 * `sideboard-rekey`: the cloud host runs it as root over the Sprites exec API
 * at every start (docs/system/self-hosted-cloud.md §21.3). It prints one JSON
 * line: this boot's public key and the machine token's hash, never the token.
 */
try {
  if (process.getuid?.() !== 0) throw new Error('rekey runs as root');
  console.log(rekey({ sprite: process.env.SPRITE_NAME?.trim() ?? '' }));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
