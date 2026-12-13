import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * One row per address. `confirmed_at` stays NULL until the person clicks the link in the
 * confirmation email; only confirmed rows ever get sale alerts. Unsubscribing deletes the row.
 */
export function openDb(file = process.env.DB_PATH || resolve(here, '../data/tendies-alert.db')) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS subscribers (
      id            INTEGER PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      confirm_token TEXT UNIQUE,
      unsub_token   TEXT NOT NULL UNIQUE,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      confirm_sent_at TEXT,
      confirmed_at  TEXT
    );
  `);
  return db;
}

/** Unconfirmed signups older than this are deleted, so typos and strangers' addresses don't pile up. */
export const PENDING_DAYS = 7;

export function purgeStale(db) {
  return db.prepare(
    `DELETE FROM subscribers WHERE confirmed_at IS NULL
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)`
  ).run(`-${PENDING_DAYS} days`).changes;
}
