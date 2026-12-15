import { sha256B64url, utf8 } from '../encoding.js';
import type { CardSpec } from '../host/host-journal-ops.js';

/** A connector-consent card as S3b will raise it (§17.4), for the S1 checks that answer one. */
export function consentCard(askId: string): CardSpec {
  return {
    askId,
    kind: 'connector-consent',
    fields: {
      authRequestId: `auth-${askId}`,
      clientId: 'https://claude.ai/oauth/mcp-client-metadata',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback',
      codeChallenge: sha256B64url(utf8(`verifier-${askId}`)),
      resource: 'https://cloud.example.dev/mcp',
      scopes: ['cloud:read', 'cloud:write'],
      projects: ['proj-a'],
      shortCode: 'K7QX-42',
    },
  };
}
