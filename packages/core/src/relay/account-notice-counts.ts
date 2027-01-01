import type { DatabaseSync } from 'node:sqlite';

/** No limit looks back further, so no count is kept longer. */
export const ACCOUNT_COUNT_KEEP_MS = 24 * 3_600_000;

/**
 * What the relay keeps to limit account notices: the account, which notice and
 * when, for a day. Kept whether or not account events are stored.
 */
export class AccountNoticeCounts {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS account_notice_counts (account_id TEXT NOT NULL, kind TEXT NOT NULL, sent_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS account_notice_counts_account ON account_notice_counts(account_id, kind, sent_at);
    `);
  }

  over(accountId: string, kind: string, limits: readonly { max: number; windowMs: number }[], now: number): boolean {
    return limits.some(({ max, windowMs }) => {
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM account_notice_counts WHERE account_id = ? AND kind = ? AND sent_at > ?').get(accountId, kind, now - windowMs) as { n: number };
      return n >= max;
    });
  }

  add(accountId: string, kind: string, now: number): void {
    this.db.prepare('INSERT INTO account_notice_counts (account_id, kind, sent_at) VALUES (?, ?, ?)').run(accountId, kind, now);
  }

  purge(now: number): void {
    this.db.prepare('DELETE FROM account_notice_counts WHERE sent_at <= ?').run(now - ACCOUNT_COUNT_KEEP_MS);
  }
}
