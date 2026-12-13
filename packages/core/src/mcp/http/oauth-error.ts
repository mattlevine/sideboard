/** An OAuth error response (RFC 6749 §5.2): `error`, `error_description`, and the HTTP status. */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    description: string,
    readonly status = 400,
    /** Seconds, sent as `Retry-After` (a 429). */
    readonly retryAfter?: number,
  ) {
    super(description);
  }
  toJSON(): { error: string; error_description: string } {
    return { error: this.error, error_description: this.message };
  }
}
