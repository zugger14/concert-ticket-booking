import crypto from 'node:crypto';
import type { InventoryEventBus } from './events.js';
import type { PaymentGateway } from './payment.js';
import type { BookingStore } from './stores/types.js';
import type {
  Booking,
  CatalogResponse,
  CreateBookingInput,
  TierId,
} from './types.js';

export interface BookingServiceOptions {
  /** How long a PENDING reservation holds inventory before auto-expiry (default: 5 minutes) */
  holdTtlMs?: number;
  /** Optional pub/sub bus to push live availability changes to SSE subscribers */
  eventBus?: InventoryEventBus;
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
 * Our implementation eliminates that race condition using a 3-phase pattern
 * backed by a transactional `BookingStore` (SQLite locally or PostgreSQL in production):
 *
 *   PHASE 1 — Atomic Short-Lived Reservation (DB transaction, < 5ms):
 *     - Reclaim any expired PENDING holds.
 *     - Enforce `Idempotency-Key` uniqueness (replay / block in-flight / detect payload mismatch).
 *     - Process requested tiers in canonical sorted order (prevents deadlocks).
 *     - Atomically decrement inventory with a guarded conditional UPDATE:
 *         UPDATE ticket_tiers
 *         SET available_quantity = available_quantity - ?
 *         WHERE id = ? AND available_quantity >= ?
 *     - Insert the booking as `status = 'PENDING'` with an `expires_at` TTL.
 *     - COMMIT immediately so the DB lock is NEVER held during network I/O!
 *
 *   PHASE 2 — Simulated Payment (async I/O, OUTSIDE any DB lock):
 *     Call the payment gateway. Because inventory was already atomically
 *     reserved in Phase 1, no other concurrent user can claim those same tickets.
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
  private readonly eventBus?: InventoryEventBus;

  constructor(
    private readonly store: BookingStore,
    private readonly paymentGateway: PaymentGateway,
    options: BookingServiceOptions = {}
  ) {
    this.holdTtlMs = options.holdTtlMs ?? 5 * 60 * 1000;
    this.eventBus = options.eventBus;
  }

  getStorageEngine(): 'sqlite' | 'postgres' {
    return this.store.engine;
  }

  async getCatalog(): Promise<CatalogResponse> {
    return this.store.getCatalog();
  }

  async listBookings(limit = 50): Promise<Booking[]> {
    return this.store.listBookings(limit);
  }

  async getBookingById(bookingId: string): Promise<Booking> {
    return this.store.getBookingById(bookingId);
  }

  async releaseExpiredHolds(nowIso?: string): Promise<number> {
    const released = await this.store.releaseExpiredHolds(nowIso);
    if (released > 0) {
      await this.broadcastCatalog();
    }
    return released;
  }

  async createBooking(
    input: CreateBookingInput,
    idempotencyKey: string
  ): Promise<Booking> {
    const requestHash = this.computeRequestHash(input);

    // PHASE 1: Short atomic reservation in the transactional store
    const phase1 = await this.store.reserveTicketsPhase1({
      input,
      idempotencyKey,
      requestHash,
      holdTtlMs: this.holdTtlMs,
    });

    if (phase1.kind === 'REPLAY') {
      return phase1.booking;
    }

    // Notify connected live UI clients immediately that tickets are now held
    await this.broadcastCatalog();

    // PHASE 2: Async payment simulation (OUTSIDE any DB transaction/lock)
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
      paymentSuccess = false;
      failureReason =
        err instanceof Error ? `Payment gateway error: ${err.message}` : 'Payment gateway error';
    }

    // PHASE 3: Atomic confirm or compensating release of reserved inventory
    const finalizedBooking = await this.store.finalizeBookingPhase3({
      bookingId: phase1.bookingId,
      reservedItems: phase1.reservedItems,
      outcome: {
        success: paymentSuccess,
        paymentReference,
        failureReason,
      },
    });

    // Broadcast updated inventory (especially important when payment failed and restored tickets)
    await this.broadcastCatalog();

    return finalizedBooking;
  }

  async resetDemoState(
    customCapacities?: Partial<Record<TierId, number>>
  ): Promise<CatalogResponse> {
    const catalog = await this.store.resetDemoState(customCapacities);
    this.eventBus?.publishCatalog(catalog);
    return catalog;
  }

  private async broadcastCatalog(): Promise<void> {
    if (!this.eventBus || this.eventBus.listenerCount() === 0) {
      return;
    }
    try {
      const catalog = await this.store.getCatalog();
      this.eventBus.publishCatalog(catalog);
    } catch {
      // Non-fatal: live SSE clients will sync on next update or reconnect
    }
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
