import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TIERS, runInImmediateTransaction } from './db.js';
import type { PaymentGateway } from './payment.js';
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

export interface BookingServiceOptions {
  /** How long a PENDING reservation holds inventory before auto-expiry (default: 5 minutes) */
  holdTtlMs?: number;
}

/**
 * Core Ticket Booking Service.
 *
 * ============================================================================
 * HOW DOUBLE-BOOKING IS PREVENTED UNDER RACE CONDITIONS
 * ============================================================================
 *
 * A naive implementation does:
 *   1. SELECT available_quantity FROM ticket_tiers WHERE id = 'VIP'   (sees 1)
 *   2. await paymentGateway.charge(...)                                (takes 150ms!)
 *   3. UPDATE ticket_tiers SET available_quantity = available_quantity - 1
 *
 * Under concurrency, Request A and Request B BOTH read `1` in Step 1 while the
 * other is awaiting payment in Step 2 -> BOTH succeed -> DOUBLE BOOKING!
 *
 * Our implementation eliminates that race condition using a 3-phase pattern:
 *
 *   PHASE 1 — Atomic Short-Lived Reservation (DB transaction, < 5ms):
 *     Inside `BEGIN IMMEDIATE`:
 *     - Reclaim any expired PENDING holds.
 *     - Enforce `Idempotency-Key` uniqueness (prevents retries/double-clicks).
 *     - Process requested tiers in canonical sorted order (prevents deadlocks).
 *     - Atomically decrement inventory with a guarded UPDATE:
 *         UPDATE ticket_tiers
 *         SET available_quantity = available_quantity - ?
 *         WHERE id = ? AND available_quantity >= ?
 *       If `changes === 0`, throw InsufficientInventoryError and ROLLBACK everything.
 *     - Insert the booking as `status = 'PENDING'` with an `expires_at` TTL.
 *     - COMMIT immediately so the DB lock is NEVER held during network I/O!
 *
 *   PHASE 2 — Simulated Payment (async I/O, OUTSIDE any DB lock):
 *     Call the payment gateway. Because inventory was already atomically
 *     reserved in Phase 1, no other concurrent user can book those same tickets.
 *
 *   PHASE 3 — Atomic Confirm or Compensate (DB transaction, < 5ms):
 *     - Payment succeeded -> transition PENDING -> CONFIRMED.
 *     - Payment failed (or threw) -> transition PENDING -> FAILED AND atomically
 *       restore `available_quantity = available_quantity + qty` in the same tx.
 *     - Crash recovery -> if the server crashes between Phase 1 and Phase 3,
 *       `releaseExpiredHolds()` reclaims the inventory once `expires_at` passes.
 */
export class BookingService {
  private readonly holdTtlMs: number;

  constructor(
    private readonly db: DatabaseSync,
    private readonly paymentGateway: PaymentGateway,
    options: BookingServiceOptions = {}
  ) {
    this.holdTtlMs = options.holdTtlMs ?? 5 * 60 * 1000;
  }

  /**
   * Returns event details and live inventory for all ticket tiers (in USD).
   */
  getCatalog(): CatalogResponse {
    // Reclaim any abandoned holds before reading so availability is accurate.
    this.releaseExpiredHolds();

    const rows = this.db
      .prepare(
        `SELECT id, name, description, price_cents, total_quantity, available_quantity, updated_at
         FROM ticket_tiers
         ORDER BY price_cents DESC`
      )
      .all() as unknown as TierRow[];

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
      event: {
        id: 'evt-global-live-2027',
        name: 'Global Horizons World Tour — Live in Concert',
        venue: 'Metropolis Arena (Worldwide Broadcast & In-Person)',
        dateIso: '2027-06-18T19:30:00.000Z',
        currency: 'USD',
      },
      tiers,
      summary: {
        totalCapacity,
        totalAvailable,
        totalSold: totalCapacity - totalAvailable,
      },
    };
  }

  /**
   * Lists recent bookings (newest first) along with their line items.
   */
  listBookings(limit = 50): Booking[] {
    this.releaseExpiredHolds();

    const safeLimit = Math.min(Math.max(1, limit), 200);
    const rows = this.db
      .prepare(
        `SELECT * FROM bookings
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as unknown as BookingRow[];

    return rows.map((row) => this.hydrateBooking(row));
  }

  /**
   * Fetches a single booking by ID.
   */
  getBookingById(bookingId: string): Booking {
    const row = this.db
      .prepare('SELECT * FROM bookings WHERE id = ?')
      .get(bookingId) as unknown as BookingRow | undefined;

    if (!row) {
      throw new NotFoundError(`Booking ${bookingId} not found.`);
    }

    return this.hydrateBooking(row);
  }

  /**
   * Releases inventory held by any PENDING bookings whose hold TTL has elapsed.
   * Safe to call frequently and concurrently because it runs inside `BEGIN IMMEDIATE`.
   */
  releaseExpiredHolds(nowIso = new Date().toISOString()): number {
    return runInImmediateTransaction(this.db, () => this.releaseExpiredHoldsInTx(nowIso));
  }

  /**
   * Books 1+ tickets across one or more tiers safely under high concurrency.
   */
  async createBooking(
    input: CreateBookingInput,
    idempotencyKey: string
  ): Promise<Booking> {
    const requestHash = this.computeRequestHash(input);

    // ------------------------------------------------------------------------
    // PHASE 1: Atomic Reservation inside a short DB write transaction
    // ------------------------------------------------------------------------
    const phase1 = runInImmediateTransaction(this.db, () => {
      const now = new Date();
      const nowIso = now.toISOString();

      // Reclaim expired holds first so stale reservations don't block real buyers.
      this.releaseExpiredHoldsInTx(nowIso);

      // 1a. Check Idempotency-Key before mutating any inventory.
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

        // Replay the exact finalized result (CONFIRMED, FAILED, or EXPIRED)
        return {
          kind: 'REPLAY' as const,
          booking: {
            ...this.hydrateBooking(existing),
            idempotentReplay: true,
          },
        };
      }

      // 1b. Atomically decrement inventory for each tier in canonical sorted order.
      // Because `input.items` is sorted by `tierId`, all transactions lock rows in
      // the exact same order, preventing circular-wait deadlocks.
      const updateTierStmt = this.db.prepare(`
        UPDATE ticket_tiers
        SET available_quantity = available_quantity - ?, updated_at = ?
        WHERE id = ? AND available_quantity >= ?
      `);
      const selectTierStmt = this.db.prepare(
        'SELECT id, name, price_cents, available_quantity FROM ticket_tiers WHERE id = ?'
      );

      let totalCents = 0;
      const reservedItems: Array<{
        tierId: TierId;
        tierName: string;
        quantity: number;
        unitPriceCents: number;
      }> = [];

      for (const item of input.items) {
        const tier = selectTierStmt.get(item.tierId) as
          | { id: TierId; name: string; price_cents: number; available_quantity: number }
          | undefined;

        if (!tier) {
          throw new NotFoundError(`Ticket tier ${item.tierId} does not exist.`);
        }

        // Guarded atomic decrement: succeeds ONLY if available_quantity >= requested.
        const result = updateTierStmt.run(
          item.quantity,
          nowIso,
          item.tierId,
          item.quantity
        );

        if (result.changes === 0) {
          // Throwing here triggers automatic ROLLBACK of any earlier tiers in this order.
          throw new InsufficientInventoryError(
            tier.name,
            item.quantity,
            tier.available_quantity
          );
        }

        totalCents += tier.price_cents * item.quantity;
        reservedItems.push({
          tierId: tier.id,
          tierName: tier.name,
          quantity: item.quantity,
          unitPriceCents: tier.price_cents,
        });
      }

      // 1c. Create the PENDING booking hold record.
      const bookingId = `BK-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
      const expiresAtIso = new Date(now.getTime() + this.holdTtlMs).toISOString();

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
        insertItemStmt.run(
          bookingId,
          reserved.tierId,
          reserved.quantity,
          reserved.unitPriceCents
        );
      }

      return {
        kind: 'RESERVED' as const,
        bookingId,
        totalCents,
        reservedItems,
      };
    });

    // If this was an idempotent retry of a completed booking, return immediately!
    if (phase1.kind === 'REPLAY') {
      return phase1.booking;
    }

    // ------------------------------------------------------------------------
    // PHASE 2: Async Payment Simulation (OUTSIDE any DB transaction/lock)
    // ------------------------------------------------------------------------
    let paymentSuccess = false;
    let paymentReference: string | null = null;
    let failureReason: string | null = null;

    try {
      const paymentResult = await this.paymentGateway.charge({
        bookingId: phase1.bookingId,
        amountCents: phase1.totalCents,
        currency: 'USD',
        userName: input.userName,
        userCountry: input.userCountry,
        mode: input.paymentMode ?? 'success',
      });

      paymentSuccess = paymentResult.success;
      paymentReference = paymentResult.paymentReference;
      failureReason = paymentResult.failureReason;
    } catch (err) {
      // Any unexpected gateway error must safely release the reserved tickets.
      paymentSuccess = false;
      failureReason =
        err instanceof Error ? `Payment gateway error: ${err.message}` : 'Payment gateway error';
    }

    // ------------------------------------------------------------------------
    // PHASE 3: Atomic Finalization (Confirm or Compensate/Release Inventory)
    // ------------------------------------------------------------------------
    const finalizedBooking = runInImmediateTransaction(this.db, () => {
      const nowIso = new Date().toISOString();
      const current = this.db
        .prepare('SELECT * FROM bookings WHERE id = ?')
        .get(phase1.bookingId) as unknown as BookingRow | undefined;

      if (!current) {
        throw new NotFoundError(`Booking ${phase1.bookingId} disappeared during checkout.`);
      }

      // Guard against a payment response arriving after the hold already expired.
      if (current.status !== 'PENDING') {
        throw new AppError(
          `Booking hold expired before payment completed (status: ${current.status}). Any captured charge would be automatically refunded.`,
          409,
          'BOOKING_HOLD_EXPIRED',
          { bookingId: current.id, status: current.status }
        );
      }

      if (paymentSuccess) {
        this.db
          .prepare(
            `UPDATE bookings
             SET status = 'CONFIRMED', payment_reference = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`
          )
          .run(paymentReference, nowIso, phase1.bookingId);
      } else {
        // Compensating action: mark FAILED and atomically restore every reserved ticket.
        this.db
          .prepare(
            `UPDATE bookings
             SET status = 'FAILED', failure_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`
          )
          .run(failureReason ?? 'Payment failed', nowIso, phase1.bookingId);

        const restoreStmt = this.db.prepare(
          `UPDATE ticket_tiers
           SET available_quantity = available_quantity + ?, updated_at = ?
           WHERE id = ?`
        );

        for (const item of phase1.reservedItems) {
          restoreStmt.run(item.quantity, nowIso, item.tierId);
        }
      }

      const updated = this.db
        .prepare('SELECT * FROM bookings WHERE id = ?')
        .get(phase1.bookingId) as unknown as BookingRow;

      return this.hydrateBooking(updated);
    });

    return finalizedBooking;
  }

  /**
   * Resets demo inventory and clears booking history (useful for demos and interviews).
   */
  resetDemoState(customCapacities?: Partial<Record<TierId, number>>): CatalogResponse {
    runInImmediateTransaction(this.db, () => {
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

  private releaseExpiredHoldsInTx(nowIso: string): number {
    const expiredBookings = this.db
      .prepare(
        `SELECT id FROM bookings
         WHERE status = 'PENDING' AND expires_at <= ?`
      )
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

  private computeRequestHash(input: CreateBookingInput): string {
    const canonical = JSON.stringify({
      userName: input.userName,
      userCountry: input.userCountry,
      items: input.items,
    });
    return crypto.createHash('sha256').update(canonical).digest('hex');
  }
}
