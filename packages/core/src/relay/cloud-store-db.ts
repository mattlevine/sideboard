import { createHash, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/** The relay cloud store's SQLite opening and hashing helpers (cloud-store.ts). */

function thisModuleFile(): string {
  // eslint-disable-next-line camelcase
  const cjsFile = typeof __filename !== 'undefined' ? __filename : '';
  return cjsFile || process.argv[1] || join(process.cwd(), 'package.json');
}

export function openDatabase(filePath: string): DatabaseSync {
  const req = createRequire(thisModuleFile());
  const specifier = 'node:sqlite';
  const { DatabaseSync: SqliteDatabase } = req(specifier) as typeof import('node:sqlite');
  const db = new SqliteDatabase(filePath);
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
