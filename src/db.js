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

    -- A sale Aldi Stranding reported, one row per weekly ad. Kept until the sale ends.
    CREATE TABLE IF NOT EXISTS sales (
      sale_id    TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      price      REAL,
      deal       TEXT,
      from_at    TEXT,
      until      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- Who already got which sale, so a repeated report or a restart never emails anyone twice.
    CREATE TABLE IF NOT EXISTS deliveries (
      sale_id       TEXT NOT NULL REFERENCES sales(sale_id) ON DELETE CASCADE,
      subscriber_id INTEGER NOT NULL REFERENCES subscribers(id) ON DELETE CASCADE,
      sent_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (sale_id, subscriber_id)
    );
  `);
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

/** Unconfirmed signups older than this are deleted, so typos and strangers' addresses don't pile up. */
export const PENDING_DAYS = 7;

export function purgeStale(db) {
  db.prepare("DELETE FROM sales WHERE until < strftime('%Y-%m-%dT%H:%M:%fZ','now')").run();
  return db.prepare(
    `DELETE FROM subscribers WHERE confirmed_at IS NULL
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now', ?)`
  ).run(`-${PENDING_DAYS} days`).changes;
}
