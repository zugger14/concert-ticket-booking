import crypto from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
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
  type TierId,
} from '../types.js';
import { buildCatalogResponse } from './sqliteStore.js';
import {
  DEFAULT_TIERS,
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
 * Production PostgreSQL transactional store (activated when `DATABASE_URL` is set).
 *
 * Concurrency guarantees across horizontally scaled Node.js API instances:
 * - Row-level atomic conditional `UPDATE ticket_tiers SET available_quantity = available_quantity - $1
 *   WHERE id = $2 AND available_quantity >= $1 RETURNING ...` eliminates TOCTOU races.
 * - Canonical tier ordering (`FRONT_ROW` -> `GA` -> `VIP`) guarantees deadlock-free multi-tier locking.
 * - `SELECT ... FOR UPDATE SKIP LOCKED` lets multiple hold-reaper workers run concurrently
 *   without colliding on the same expired bookings.
 * - Unique constraint on `idempotency_key` handles concurrent duplicate requests cleanly
 *   (catching SQLSTATE `23505` unique_violation if two identical keys race simultaneously).
 */
export class PostgresBookingStore implements BookingStore {
  readonly engine = 'postgres' as const;
  private readonly pool: Pool;

  constructor(connectionString: string) {
    // Strip sslmode query param when configuring pg TLS explicitly so AWS RDS
    // connections work seamlessly over TLS without self-signed CA errors.
    const requiresSsl =
      /[?&]sslmode=(require|verify-ca|verify-full)/i.test(connectionString) ||
      process.env.PGSSLMODE === 'require';
    const normalizedUrl = requiresSsl
      ? connectionString.replace(/([?&])sslmode=[^&]+&?/i, '$1').replace(/[?&]$/, '')
      : connectionString;

    this.pool = new Pool({
      connectionString: normalizedUrl,
      ssl: requiresSsl ? { rejectUnauthorized: false } : undefined,
      max: Number(process.env.PG_POOL_MAX ?? 20),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ticket_tiers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        price_cents INTEGER NOT NULL CHECK (price_cents > 0),
        total_quantity INTEGER NOT NULL CHECK (total_quantity >= 0),
        available_quantity INTEGER NOT NULL CHECK (
          available_quantity >= 0 AND available_quantity <= total_quantity
        ),
        updated_at TIMESTAMPTZ NOT NULL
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
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS booking_items (
        id SERIAL PRIMARY KEY,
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
    for (const tier of DEFAULT_TIERS) {
      await this.pool.query(
        `INSERT INTO ticket_tiers (
          id, name, description, price_cents, total_quantity, available_quantity, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (id) DO NOTHING`,
        [
          tier.id,
          tier.name,
          tier.description,
          tier.priceCents,
          tier.totalQuantity,
          tier.totalQuantity,
          now,
        ]
      );
    }
  }

  async getCatalog(): Promise<CatalogResponse> {
    await this.releaseExpiredHolds();

    const { rows } = await this.pool.query<TierRow>(
      `SELECT id, name, description, price_cents, total_quantity, available_quantity,
              to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
       FROM ticket_tiers
       ORDER BY price_cents DESC`
    );

    return buildCatalogResponse(rows);
  }

  async listBookings(limit: number): Promise<Booking[]> {
    await this.releaseExpiredHolds();

    const safeLimit = Math.min(Math.max(1, limit), 200);
    const { rows } = await this.pool.query<BookingRow>(
      `SELECT id, idempotency_key, request_hash, user_name, user_country, status, currency,
              total_cents, payment_reference, failure_reason,
              created_at::text, updated_at::text, expires_at::text
       FROM bookings
       ORDER BY created_at DESC
       LIMIT $1`,
      [safeLimit]
    );

    return Promise.all(rows.map((row) => this.hydrateBooking(this.pool, row)));
  }

  async getBookingById(bookingId: string): Promise<Booking> {
    const { rows } = await this.pool.query<BookingRow>(
      `SELECT id, idempotency_key, request_hash, user_name, user_country, status, currency,
              total_cents, payment_reference, failure_reason,
              created_at::text, updated_at::text, expires_at::text
       FROM bookings WHERE id = $1`,
      [bookingId]
    );

    if (rows.length === 0) {
      throw new NotFoundError(`Booking ${bookingId} not found.`);
    }

    return this.hydrateBooking(this.pool, rows[0]);
  }

  async releaseExpiredHolds(nowIso = new Date().toISOString()): Promise<number> {
    return this.withTransaction((client) => this.releaseExpiredHoldsInTx(client, nowIso));
  }

  async reserveTicketsPhase1(params: {
    input: CreateBookingInput;
    idempotencyKey: string;
    requestHash: string;
    holdTtlMs: number;
  }): Promise<ReservePhase1Result> {
    const { input, idempotencyKey, requestHash, holdTtlMs } = params;

    try {
      return await this.withTransaction(async (client) => {
        const now = new Date();
        const nowIso = now.toISOString();

        await this.releaseExpiredHoldsInTx(client, nowIso);

        // Lock existing idempotency row if present
        const existingRes = await client.query<BookingRow>(
          `SELECT id, idempotency_key, request_hash, user_name, user_country, status, currency,
                  total_cents, payment_reference, failure_reason,
                  created_at::text, updated_at::text, expires_at::text
           FROM bookings WHERE idempotency_key = $1 FOR UPDATE`,
          [idempotencyKey]
        );

        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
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
              ...(await this.hydrateBooking(client, existing)),
              idempotentReplay: true,
            },
          };
        }

        let totalCents = 0;
        const reservedItems: ReservedItem[] = [];

        // Canonical sorted tier order prevents deadlocks across concurrent multi-tier bookings.
        for (const item of input.items) {
          const updated = await client.query<{
            id: TierId;
            name: string;
            price_cents: number;
          }>(
            `UPDATE ticket_tiers
             SET available_quantity = available_quantity - $1, updated_at = $2
             WHERE id = $3 AND available_quantity >= $1
             RETURNING id, name, price_cents`,
            [item.quantity, nowIso, item.tierId]
          );

          if (updated.rows.length === 0) {
            const tierRes = await client.query<{ name: string; available_quantity: number }>(
              'SELECT name, available_quantity FROM ticket_tiers WHERE id = $1',
              [item.tierId]
            );
            if (tierRes.rows.length === 0) {
              throw new NotFoundError(`Ticket tier ${item.tierId} does not exist.`);
            }
            throw new InsufficientInventoryError(
              tierRes.rows[0].name,
              item.quantity,
              tierRes.rows[0].available_quantity
            );
          }

          const tier = updated.rows[0];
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

        await client.query(
          `INSERT INTO bookings (
            id, idempotency_key, request_hash, user_name, user_country,
            status, currency, total_cents, payment_reference, failure_reason,
            created_at, updated_at, expires_at
          ) VALUES ($1, $2, $3, $4, $5, 'PENDING', 'USD', $6, NULL, NULL, $7, $8, $9)`,
          [
            bookingId,
            idempotencyKey,
            requestHash,
            input.userName,
            input.userCountry,
            totalCents,
            nowIso,
            nowIso,
            expiresAtIso,
          ]
        );

        for (const reserved of reservedItems) {
          await client.query(
            `INSERT INTO booking_items (booking_id, tier_id, quantity, unit_price_cents)
             VALUES ($1, $2, $3, $4)`,
            [bookingId, reserved.tierId, reserved.quantity, reserved.unitPriceCents]
          );
        }

        return {
          kind: 'RESERVED' as const,
          bookingId,
          totalCents,
          reservedItems,
        };
      });
    } catch (error) {
      // Handle simultaneous race on the same brand-new Idempotency-Key (PG unique_violation 23505)
      if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505') {
        throw new IdempotencyConflictError(
          'A booking with this Idempotency-Key is currently being processed. Please retry shortly.',
          409,
          'BOOKING_IN_PROGRESS'
        );
      }
      throw error;
    }
  }

  async finalizeBookingPhase3(params: {
    bookingId: string;
    reservedItems: ReservedItem[];
    outcome: FinalizePaymentOutcome;
  }): Promise<Booking> {
    const { bookingId, reservedItems, outcome } = params;

    return this.withTransaction(async (client) => {
      const nowIso = new Date().toISOString();
      const currentRes = await client.query<BookingRow>(
        `SELECT id, idempotency_key, request_hash, user_name, user_country, status, currency,
                total_cents, payment_reference, failure_reason,
                created_at::text, updated_at::text, expires_at::text
         FROM bookings WHERE id = $1 FOR UPDATE`,
        [bookingId]
      );

      if (currentRes.rows.length === 0) {
        throw new NotFoundError(`Booking ${bookingId} disappeared during checkout.`);
      }

      const current = currentRes.rows[0];
      if (current.status !== 'PENDING') {
        throw new AppError(
          `Booking hold expired before payment completed (status: ${current.status}). Any captured charge would be automatically refunded.`,
          409,
          'BOOKING_HOLD_EXPIRED',
          { bookingId: current.id, status: current.status }
        );
      }

      if (outcome.success) {
        await client.query(
          `UPDATE bookings
           SET status = 'CONFIRMED', payment_reference = $1, updated_at = $2
           WHERE id = $3 AND status = 'PENDING'`,
          [outcome.paymentReference, nowIso, bookingId]
        );
      } else {
        await client.query(
          `UPDATE bookings
           SET status = 'FAILED', failure_reason = $1, updated_at = $2
           WHERE id = $3 AND status = 'PENDING'`,
          [outcome.failureReason ?? 'Payment failed', nowIso, bookingId]
        );

        for (const item of reservedItems) {
          await client.query(
            `UPDATE ticket_tiers
             SET available_quantity = available_quantity + $1, updated_at = $2
             WHERE id = $3`,
            [item.quantity, nowIso, item.tierId]
          );
        }
      }

      const updatedRes = await client.query<BookingRow>(
        `SELECT id, idempotency_key, request_hash, user_name, user_country, status, currency,
                total_cents, payment_reference, failure_reason,
                created_at::text, updated_at::text, expires_at::text
         FROM bookings WHERE id = $1`,
        [bookingId]
      );

      return this.hydrateBooking(client, updatedRes.rows[0]);
    });
  }

  async resetDemoState(
    customCapacities?: Partial<Record<TierId, number>>
  ): Promise<CatalogResponse> {
    await this.withTransaction(async (client) => {
      const nowIso = new Date().toISOString();
      await client.query('DELETE FROM booking_items');
      await client.query('DELETE FROM bookings');

      for (const tier of DEFAULT_TIERS) {
        const capacity = customCapacities?.[tier.id] ?? tier.totalQuantity;
        const safeCapacity = Math.max(0, Math.min(10000, Math.floor(capacity)));
        await client.query(
          `UPDATE ticket_tiers
           SET total_quantity = $1, available_quantity = $2, updated_at = $3
           WHERE id = $4`,
          [safeCapacity, safeCapacity, nowIso, tier.id]
        );
      }
    });

    return this.getCatalog();
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async releaseExpiredHoldsInTx(client: PoolClient, nowIso: string): Promise<number> {
    // FOR UPDATE SKIP LOCKED lets multiple API pods run hold reapers concurrently without blocking each other.
    const expired = await client.query<{ id: string }>(
      `SELECT id FROM bookings
       WHERE status = 'PENDING' AND expires_at <= $1
       FOR UPDATE SKIP LOCKED`,
      [nowIso]
    );

    if (expired.rows.length === 0) {
      return 0;
    }

    let released = 0;
    for (const row of expired.rows) {
      const mark = await client.query(
        `UPDATE bookings
         SET status = 'EXPIRED', failure_reason = 'Reservation hold timed out', updated_at = $1
         WHERE id = $2 AND status = 'PENDING'`,
        [nowIso, row.id]
      );

      if ((mark.rowCount ?? 0) > 0) {
        const items = await client.query<{ tier_id: TierId; quantity: number }>(
          'SELECT tier_id, quantity FROM booking_items WHERE booking_id = $1',
          [row.id]
        );
        for (const item of items.rows) {
          await client.query(
            `UPDATE ticket_tiers
             SET available_quantity = available_quantity + $1, updated_at = $2
             WHERE id = $3`,
            [item.quantity, nowIso, item.tier_id]
          );
        }
        released += 1;
      }
    }

    return released;
  }

  private async hydrateBooking(
    queryable: Pool | PoolClient,
    row: BookingRow
  ): Promise<Booking> {
    const itemRes = await queryable.query<BookingItemRow>(
      `SELECT bi.tier_id, tt.name AS tier_name, bi.quantity, bi.unit_price_cents
       FROM booking_items bi
       JOIN ticket_tiers tt ON tt.id = bi.tier_id
       WHERE bi.booking_id = $1
       ORDER BY bi.tier_id ASC`,
      [row.id]
    );

    const items: BookingItem[] = itemRes.rows.map((item) => ({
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
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }
}
