import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TierId } from './types.js';

export interface TierSeedConfig {
  id: TierId;
  name: string;
  description: string;
  priceCents: number;
  totalQuantity: number;
}

/**
 * Default concert catalog matching the assignment specification:
 * - VIP: $100
 * - Front Row: $50
 * - General Admission (GA): $10
 */
export const DEFAULT_TIERS: TierSeedConfig[] = [
  {
    id: 'VIP',
    name: 'VIP',
    description: 'Backstage lounge access, priority entry, and dedicated viewing deck',
    priceCents: 10000,
    totalQuantity: 20,
  },
  {
    id: 'FRONT_ROW',
    name: 'Front Row',
    description: 'Reserved seated section directly in front of the main stage',
    priceCents: 5000,
    totalQuantity: 50,
  },
  {
    id: 'GA',
    name: 'General Admission (GA)',
    description: 'Standing floor and main arena open access',
    priceCents: 1000,
    totalQuantity: 150,
  },
];

/**
 * Opens and initializes the transactional SQLite database.
 *
 * WHY SQLite (`node:sqlite`) HERE:
 * - Zero external infrastructure required for evaluators (`npm run dev` just works).
 * - Full ACID transactions, foreign keys, UNIQUE constraints, and CHECK constraints.
 * - Uses WAL (Write-Ahead Logging) + `BEGIN IMMEDIATE` to serialize writes safely.
 *
 * PRODUCTION EQUIVALENT (PostgreSQL):
 * In production at 1M DAU / 50k concurrent users, we swap this connection layer for
 * PostgreSQL (`pg` pool) using the exact same relational schema, replacing `BEGIN IMMEDIATE`
 * with `BEGIN` + atomic conditional `UPDATE ... WHERE available_quantity >= $1 RETURNING *`
 * (or `SELECT ... FOR UPDATE` in canonical tier order). See README.md for full details.
 */
export function createDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  // WAL mode allows concurrent readers while a writer transaction is active.
  db.exec('PRAGMA journal_mode = WAL;');
  // Wait up to 5 seconds if another process/connection holds the write lock.
  db.exec('PRAGMA busy_timeout = 5000;');
  // Enforce relational integrity on booking_items -> bookings / ticket_tiers.
  db.exec('PRAGMA foreign_keys = ON;');

  initializeSchema(db);
  seedDefaultTiers(db);

  return db;
}

function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ticket_tiers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      price_cents INTEGER NOT NULL CHECK (price_cents > 0),
      total_quantity INTEGER NOT NULL CHECK (total_quantity >= 0),
      -- Defense-in-depth invariant: the database itself refuses negative inventory
      -- even if application code ever had a bug.
      available_quantity INTEGER NOT NULL CHECK (
        available_quantity >= 0 AND available_quantity <= total_quantity
      ),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      -- Unique constraint guarantees two concurrent requests with the same
      -- Idempotency-Key can never create duplicate booking records.
      idempotency_key TEXT NOT NULL UNIQUE,
      request_hash TEXT NOT NULL,
      user_name TEXT NOT NULL,
      user_country TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'CONFIRMED', 'FAILED', 'EXPIRED')),
      currency TEXT NOT NULL DEFAULT 'USD',
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      payment_reference TEXT,
      failure_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS booking_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      tier_id TEXT NOT NULL REFERENCES ticket_tiers(id),
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0)
    );

    CREATE INDEX IF NOT EXISTS idx_bookings_status_expires
      ON bookings(status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_bookings_created_at
      ON bookings(created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_booking_items_booking_id
      ON booking_items(booking_id);
  `);
}

export function seedDefaultTiers(
  db: DatabaseSync,
  tiers: TierSeedConfig[] = DEFAULT_TIERS
): void {
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO ticket_tiers (
      id, name, description, price_cents, total_quantity, available_quantity, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  for (const tier of tiers) {
    insert.run(
      tier.id,
      tier.name,
      tier.description,
      tier.priceCents,
      tier.totalQuantity,
      tier.totalQuantity,
      now
    );
  }
}

/**
 * Executes `fn` inside a `BEGIN IMMEDIATE` SQLite transaction.
 *
 * WHY `BEGIN IMMEDIATE` (NOT plain `BEGIN` / `DEFERRED`):
 * A plain deferred transaction starts as a read transaction and upgrades to a write
 * lock only on the first UPDATE. If two connections both read `available_quantity = 1`
 * and then try to upgrade, SQLite immediately aborts one with `SQLITE_BUSY` deadlock.
 * `BEGIN IMMEDIATE` acquires the write lock upfront at transaction start, cleanly
 * serializing writers and preventing check-then-act races across processes.
 */
export function runInImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if SQLite already rolled back the transaction.
    }
    throw error;
  }
}
