import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  IdempotencyConflictError,
  InsufficientInventoryError,
  NotFoundError,
  type Booking,
  type BookingItem,
  type BookingStatus,
  type CatalogResponse,
  type CreateBookingInput,
  type TicketTier,
  type TierId,
} from '../types.js';
import {
  DEFAULT_TIERS,
  EVENT_METADATA,
  type BookingStore,
  type FinalizePaymentOutcome,
  type ReservedItem,
  type ReservePhase1Result,
} from './types.js';

interface TierRow {
  id: TierId;
  name: string;
  description: string;
  price_cents: number;
  total_quantity: number;
  available_quantity: number;
  updated_at: string;
}

interface BookingRow {
  id: string;
  idempotency_key: string;
  request_hash: string;
  user_name: string;
  user_country: string;
  status: BookingStatus;
  currency: 'USD';
  total_cents: number;
  payment_reference: string | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
}

interface BookingItemRow {
  tier_id: TierId;
  tier_name: string;
  quantity: number;
  unit_price_cents: number;
}

/**
 * Zero-setup ACID SQLite store using Node's built-in `node:sqlite`.
 *
 * Concurrency guarantees:
 * - `PRAGMA journal_mode = WAL` allows concurrent reads while writes commit.
 * - `BEGIN IMMEDIATE` acquires the RESERVED write lock upfront, serializing
 *   writers cleanly without read-to-write upgrade deadlocks.
 * - Guarded atomic `UPDATE ticket_tiers SET available_quantity = available_quantity - ?
 *   WHERE id = ? AND available_quantity >= ?` prevents overselling.
 * - Database `CHECK (available_quantity >= 0)` & `UNIQUE (idempotency_key)` act
 *   as defense-in-depth invariants.
 */
export class SqliteBookingStore implements BookingStore {
  readonly engine = 'sqlite' as const;
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ticket_tiers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        price_cents INTEGER NOT NULL CHECK (price_cents > 0),
        total_quantity INTEGER NOT NULL CHECK (total_quantity >= 0),
        available_quantity INTEGER NOT NULL CHECK (
          available_quantity >= 0 AND available_quantity <= total_quantity
        ),
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bookings (
        id TEXT PRIMARY KEY,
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

    const now = new Date().toISOString();
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO ticket_tiers (
        id, name, description, price_cents, total_quantity, available_quantity, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const tier of DEFAULT_TIERS) {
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

  async getCatalog(): Promise<CatalogResponse> {
    await this.releaseExpiredHolds();

    const rows = this.db
      .prepare(
        `SELECT id, name, description, price_cents, total_quantity, available_quantity, updated_at
         FROM ticket_tiers
         ORDER BY price_cents DESC`
      )
      .all() as unknown as TierRow[];

    return buildCatalogResponse(rows);
  }

  async listBookings(limit: number): Promise<Booking[]> {
    await this.releaseExpiredHolds();

    const safeLimit = Math.min(Math.max(1, limit), 200);
    const rows = this.db
      .prepare(`SELECT * FROM bookings ORDER BY created_at DESC LIMIT ?`)
      .all(safeLimit) as unknown as BookingRow[];

    return rows.map((row) => this.hydrateBooking(row));
  }

  async getBookingById(bookingId: string): Promise<Booking> {
    const row = this.db
      .prepare('SELECT * FROM bookings WHERE id = ?')
      .get(bookingId) as unknown as BookingRow | undefined;

    if (!row) {
      throw new NotFoundError(`Booking ${bookingId} not found.`);
    }

    return this.hydrateBooking(row);
  }

  async releaseExpiredHolds(nowIso = new Date().toISOString()): Promise<number> {
    return this.runInImmediateTransaction(() => this.releaseExpiredHoldsInTx(nowIso));
  }

  async reserveTicketsPhase1(params: {
    input: CreateBookingInput;
    idempotencyKey: string;
    requestHash: string;
    holdTtlMs: number;
  }): Promise<ReservePhase1Result> {
    const { input, idempotencyKey, requestHash, holdTtlMs } = params;

    return this.runInImmediateTransaction(() => {
      const now = new Date();
      const nowIso = now.toISOString();

      this.releaseExpiredHoldsInTx(nowIso);

      const existing = this.db
        .prepare('SELECT * FROM bookings WHERE idempotency_key = ?')
        .get(idempotencyKey) as unknown as BookingRow | undefined;

      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new IdempotencyConflictError(
            'This Idempotency-Key was already used with a different booking payload.',
            422,
            'IDEMPOTENCY_PAYLOAD_MISMATCH'
          );
        }

        if (existing.status === 'PENDING') {
          throw new IdempotencyConflictError(
            'A booking with this Idempotency-Key is currently being processed. Please retry shortly.',
            409,
            'BOOKING_IN_PROGRESS'
          );
        }

        return {
          kind: 'REPLAY' as const,
          booking: {
            ...this.hydrateBooking(existing),
            idempotentReplay: true,
          },
        };
      }

      const updateTierStmt = this.db.prepare(`
        UPDATE ticket_tiers
        SET available_quantity = available_quantity - ?, updated_at = ?
        WHERE id = ? AND available_quantity >= ?
      `);
      const selectTierStmt = this.db.prepare(
        'SELECT id, name, price_cents, available_quantity FROM ticket_tiers WHERE id = ?'
      );

      let totalCents = 0;
      const reservedItems: ReservedItem[] = [];

      // Items are already sorted by tierId in canonical order (deadlock prevention).
      for (const item of input.items) {
        const tier = selectTierStmt.get(item.tierId) as
          | { id: TierId; name: string; price_cents: number; available_quantity: number }
          | undefined;

        if (!tier) {
          throw new NotFoundError(`Ticket tier ${item.tierId} does not exist.`);
        }

        const result = updateTierStmt.run(item.quantity, nowIso, item.tierId, item.quantity);
        if (result.changes === 0) {
          throw new InsufficientInventoryError(tier.name, item.quantity, tier.available_quantity);
        }

        totalCents += tier.price_cents * item.quantity;
        reservedItems.push({
          tierId: tier.id,
          tierName: tier.name,
          quantity: item.quantity,
          unitPriceCents: tier.price_cents,
        });
      }

      const bookingId = `BK-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const expiresAtIso = new Date(now.getTime() + holdTtlMs).toISOString();

      this.db
        .prepare(
          `INSERT INTO bookings (
            id, idempotency_key, request_hash, user_name, user_country,
            status, currency, total_cents, payment_reference, failure_reason,
            created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, 'PENDING', 'USD', ?, NULL, NULL, ?, ?, ?)`
        )
        .run(
          bookingId,
          idempotencyKey,
          requestHash,
          input.userName,
          input.userCountry,
          totalCents,
          nowIso,
          nowIso,
          expiresAtIso
        );

      const insertItemStmt = this.db.prepare(
        `INSERT INTO booking_items (booking_id, tier_id, quantity, unit_price_cents)
         VALUES (?, ?, ?, ?)`
      );
      for (const reserved of reservedItems) {
        insertItemStmt.run(bookingId, reserved.tierId, reserved.quantity, reserved.unitPriceCents);
      }

      return {
        kind: 'RESERVED' as const,
        bookingId,
        totalCents,
        reservedItems,
      };
    });
  }

  async finalizeBookingPhase3(params: {
    bookingId: string;
    reservedItems: ReservedItem[];
    outcome: FinalizePaymentOutcome;
  }): Promise<Booking> {
    const { bookingId, reservedItems, outcome } = params;

    return this.runInImmediateTransaction(() => {
      const nowIso = new Date().toISOString();
      const current = this.db
        .prepare('SELECT * FROM bookings WHERE id = ?')
        .get(bookingId) as unknown as BookingRow | undefined;

      if (!current) {
        throw new NotFoundError(`Booking ${bookingId} disappeared during checkout.`);
      }

      if (current.status !== 'PENDING') {
        throw new AppError(
          `Booking hold expired before payment completed (status: ${current.status}). Any captured charge would be automatically refunded.`,
          409,
          'BOOKING_HOLD_EXPIRED',
          { bookingId: current.id, status: current.status }
        );
      }

      if (outcome.success) {
        this.db
          .prepare(
            `UPDATE bookings
             SET status = 'CONFIRMED', payment_reference = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`
          )
          .run(outcome.paymentReference, nowIso, bookingId);
      } else {
        this.db
          .prepare(
            `UPDATE bookings
             SET status = 'FAILED', failure_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`
          )
          .run(outcome.failureReason ?? 'Payment failed', nowIso, bookingId);

        const restoreStmt = this.db.prepare(
          `UPDATE ticket_tiers
           SET available_quantity = available_quantity + ?, updated_at = ?
           WHERE id = ?`
        );
        for (const item of reservedItems) {
          restoreStmt.run(item.quantity, nowIso, item.tierId);
        }
      }

      const updated = this.db
        .prepare('SELECT * FROM bookings WHERE id = ?')
        .get(bookingId) as unknown as BookingRow;
      return this.hydrateBooking(updated);
    });
  }

  async resetDemoState(
    customCapacities?: Partial<Record<TierId, number>>
  ): Promise<CatalogResponse> {
    this.runInImmediateTransaction(() => {
      const nowIso = new Date().toISOString();
      this.db.exec('DELETE FROM booking_items; DELETE FROM bookings;');

      const updateStmt = this.db.prepare(`
        UPDATE ticket_tiers
        SET total_quantity = ?, available_quantity = ?, updated_at = ?
        WHERE id = ?
      `);

      for (const tier of DEFAULT_TIERS) {
        const capacity = customCapacities?.[tier.id] ?? tier.totalQuantity;
        const safeCapacity = Math.max(0, Math.min(10000, Math.floor(capacity)));
        updateStmt.run(safeCapacity, safeCapacity, nowIso, tier.id);
      }
    });

    return this.getCatalog();
  }

  async close(): Promise<void> {
    this.db.close();
  }

  private runInImmediateTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if SQLite already rolled back.
      }
      throw error;
    }
  }

  private releaseExpiredHoldsInTx(nowIso: string): number {
    const expiredBookings = this.db
      .prepare(`SELECT id FROM bookings WHERE status = 'PENDING' AND expires_at <= ?`)
      .all(nowIso) as unknown as Array<{ id: string }>;

    if (expiredBookings.length === 0) {
      return 0;
    }

    const selectItems = this.db.prepare(
      'SELECT tier_id, quantity FROM booking_items WHERE booking_id = ?'
    );
    const restoreTier = this.db.prepare(
      `UPDATE ticket_tiers
       SET available_quantity = available_quantity + ?, updated_at = ?
       WHERE id = ?`
    );
    const markExpired = this.db.prepare(
      `UPDATE bookings
       SET status = 'EXPIRED', failure_reason = 'Reservation hold timed out', updated_at = ?
       WHERE id = ? AND status = 'PENDING'`
    );

    let releasedCount = 0;
    for (const row of expiredBookings) {
      const updated = markExpired.run(nowIso, row.id);
      if (updated.changes > 0) {
        const items = selectItems.all(row.id) as unknown as Array<{
          tier_id: TierId;
          quantity: number;
        }>;
        for (const item of items) {
          restoreTier.run(item.quantity, nowIso, item.tier_id);
        }
        releasedCount += 1;
      }
    }

    return releasedCount;
  }

  private hydrateBooking(row: BookingRow): Booking {
    const itemRows = this.db
      .prepare(
        `SELECT bi.tier_id, tt.name AS tier_name, bi.quantity, bi.unit_price_cents
         FROM booking_items bi
         JOIN ticket_tiers tt ON tt.id = bi.tier_id
         WHERE bi.booking_id = ?
         ORDER BY bi.tier_id ASC`
      )
      .all(row.id) as unknown as BookingItemRow[];

    const items: BookingItem[] = itemRows.map((item) => ({
      tierId: item.tier_id,
      tierName: item.tier_name,
      quantity: item.quantity,
      unitPriceCents: item.unit_price_cents,
      subtotalCents: item.unit_price_cents * item.quantity,
    }));

    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      userName: row.user_name,
      userCountry: row.user_country,
      status: row.status,
      currency: row.currency,
      totalCents: row.total_cents,
      totalUsd: row.total_cents / 100,
      paymentReference: row.payment_reference,
      failureReason: row.failure_reason,
      items,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
    };
  }
}

export function buildCatalogResponse(rows: TierRow[]): CatalogResponse {
  const tiers: TicketTier[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    priceCents: row.price_cents,
    priceUsd: row.price_cents / 100,
    totalQuantity: row.total_quantity,
    availableQuantity: row.available_quantity,
    reservedOrSoldQuantity: row.total_quantity - row.available_quantity,
    updatedAt: row.updated_at,
  }));

  const totalCapacity = tiers.reduce((sum, t) => sum + t.totalQuantity, 0);
  const totalAvailable = tiers.reduce((sum, t) => sum + t.availableQuantity, 0);

  return {
    event: EVENT_METADATA,
    tiers,
    summary: {
      totalCapacity,
      totalAvailable,
      totalSold: totalCapacity - totalAvailable,
    },
  };
}
