import { createHash } from 'node:crypto';

/**
 * Who may sign in to the cloud host's assistant connector, and with what
 * (docs/system/self-hosted-cloud.md §17.1, §17.2). Pure rules.
 */

export const CLOUD_SCOPES = ['cloud:read', 'cloud:write', 'cloud:transcripts'] as const;
export type CloudScope = (typeof CLOUD_SCOPES)[number];

/**
 * What a grant may hold before S4. `cloud:transcripts` is refused at consent
 * (§17.2, T11h): through S3 a workspace may hold raw credentials in its
 * transcript (T4c), and the connector's answer is not governed by egress rules.
 */
export const GRANTABLE_SCOPES: readonly CloudScope[] = ['cloud:read', 'cloud:write'];

export const isCloudScope = (s: string): s is CloudScope => (CLOUD_SCOPES as readonly string[]).includes(s);

/**
 * A project as the connector names it: `p-` and 20 base64url characters of
 * SHA-256 over the project's path. A path can name the person's home folder,
 * and R5's `projects[]` takes ids, not paths.
 */
export function projectRef(path: string): string {
  return `p-${createHash('sha256').update(path, 'utf8').digest('base64url').slice(0, 20)}`;
}

/** The folder name only, bounded: what an assistant sees beside a project's ref. */
export function projectName(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return (parts[parts.length - 1] ?? path).slice(0, 80) || '(all projects)';
}

/** Short codes: no 0/O/1/I, `XXXX-XXXX`, within R5's `SHORT_CODE_RE`. */
export const SHORT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Creates one grant may make per 24 hours (S3b check 9), unless the person set another. */
export const DEFAULT_DAILY_CREATES = 5;
