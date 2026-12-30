import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { BookingService } from './bookingService.js';
import { InventoryEventBus } from './events.js';
import {
  SimulatedPaymentGateway,
  type PaymentGateway,
  type PaymentRequest,
  type PaymentResult,
} from './payment.js';
import { SqliteBookingStore } from './stores/sqliteStore.js';

/**
 * Helper to spin up an isolated in-memory SQLite store + Express app per test.
 */
async function createTestContext(options?: {
  paymentGateway?: PaymentGateway;
  holdTtlMs?: number;
}) {
  const store = new SqliteBookingStore(':memory:');
  await store.init();
  const eventBus = new InventoryEventBus();
  const gateway = options?.paymentGateway ?? new SimulatedPaymentGateway(25, 45);
  const service = new BookingService(store, gateway, {
    holdTtlMs: options?.holdTtlMs ?? 60_000,
    eventBus,
  });
  const app = createApp(service, eventBus);
  return { store, eventBus, service, app };
}

describe('Concert Ticket Booking API', () => {
  let store: SqliteBookingStore;
  let eventBus: InventoryEventBus;
  let service: BookingService;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    const ctx = await createTestContext();
    store = ctx.store;
    eventBus = ctx.eventBus;
    service = ctx.service;
    app = ctx.app;
  });

  it('returns health status, storage engine, and X-Request-Id observability header', async () => {
    const res = await request(app)
      .get('/api/health')
      .set('X-Request-Id', 'trace-abc-123')
      .expect(200);

    expect(res.headers['x-request-id']).toBe('trace-abc-123');
    expect(res.body.status).toBe('ok');
    expect(res.body.engine).toBe('sqlite');
    expect(res.body.totalAvailableTickets).toBe(220);

    // Auto-generates X-Request-Id if omitted
    const autoRes = await request(app).get('/api/health').expect(200);
    expect(autoRes.headers['x-request-id']).toBeTruthy();
  });

  it('returns the catalog with VIP ($100), Front Row ($50), and GA ($10) tiers in USD', async () => {
    const res = await request(app).get('/api/tickets').expect(200);

    expect(res.body.event.currency).toBe('USD');
    expect(res.body.tiers).toHaveLength(3);

    const byId = Object.fromEntries(res.body.tiers.map((t: { id: string }) => [t.id, t]));
    expect(byId.VIP.priceUsd).toBe(100);
    expect(byId.FRONT_ROW.priceUsd).toBe(50);
    expect(byId.GA.priceUsd).toBe(10);
    expect(res.body.summary.totalAvailable).toBe(220);
  });

  it('books multiple tiers in one atomic order and publishes live SSE catalog updates', async () => {
    const receivedSnapshots: number[] = [];
    const unsubscribe = eventBus.subscribe((catalog) => {
      receivedSnapshots.push(catalog.summary.totalAvailable);
    });

    const res = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'order-multi-1')
      .send({
        userName: 'Aiko Tanaka',
        userCountry: 'Japan',
        items: [
          { tierId: 'VIP', quantity: 2 },       // 2 * $100 = $200
          { tierId: 'FRONT_ROW', quantity: 1 }, // 1 * $50  = $50
          { tierId: 'GA', quantity: 3 },        // 3 * $10  = $30
        ],
        paymentMode: 'success',
      })
      .expect(201);

    unsubscribe();

    expect(res.body.booking.status).toBe('CONFIRMED');
    expect(res.body.booking.totalUsd).toBe(280);
    expect(res.body.booking.currency).toBe('USD');
    expect(res.body.booking.userCountry).toBe('Japan');
    expect(res.body.booking.paymentReference).toMatch(/^PAY-/);

    // Live pub/sub event bus should have broadcast the updated availability (220 - 6 = 214)
    expect(receivedSnapshots.length).toBeGreaterThanOrEqual(1);
    expect(receivedSnapshots[receivedSnapshots.length - 1]).toBe(214);

    // Verify inventory decremented accurately
    const catalog = await request(app).get('/api/tickets').expect(200);
    const byId = Object.fromEntries(catalog.body.tiers.map((t: { id: string }) => [t.id, t]));
    expect(byId.VIP.availableQuantity).toBe(18);
    expect(byId.FRONT_ROW.availableQuantity).toBe(49);
    expect(byId.GA.availableQuantity).toBe(147);
  });

  it('PREVENTS DOUBLE-BOOKING when 20 concurrent users race for the last 1 VIP ticket', async () => {
    await request(app)
      .post('/api/demo/reset')
      .send({ capacities: { VIP: 1, FRONT_ROW: 10, GA: 10 } })
      .expect(200);

    const countries = ['USA', 'India', 'Germany', 'Brazil', 'Japan', 'UK', 'Nigeria', 'Australia'];
    const requests = Array.from({ length: 20 }, (_, i) =>
      request(app)
        .post('/api/bookings')
        .set('Idempotency-Key', `race-last-vip-${i}`)
        .send({
          userName: `Global Fan #${i + 1}`,
          userCountry: countries[i % countries.length],
          items: [{ tierId: 'VIP', quantity: 1 }],
          paymentMode: 'success',
        })
    );

    const responses = await Promise.all(requests);

    const succeeded = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 409);

    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(19);
    for (const fail of rejected) {
      expect(fail.body.error.code).toBe('INSUFFICIENT_INVENTORY');
    }

    const catalog = await request(app).get('/api/tickets').expect(200);
    const vip = catalog.body.tiers.find((t: { id: string }) => t.id === 'VIP');
    expect(vip.availableQuantity).toBe(0);
    expect(vip.reservedOrSoldQuantity).toBe(1);
  });

  it('PREVENTS OVERSELLING when 25 concurrent buyers request 2 tickets each with only 5 left', async () => {
    await request(app)
      .post('/api/demo/reset')
      .send({ capacities: { VIP: 0, FRONT_ROW: 5, GA: 0 } })
      .expect(200);

    const responses = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        request(app)
          .post('/api/bookings')
          .set('Idempotency-Key', `race-multi-qty-${i}`)
          .send({
            userName: `Buyer ${i}`,
            userCountry: 'Canada',
            items: [{ tierId: 'FRONT_ROW', quantity: 2 }],
            paymentMode: 'success',
          })
      )
    );

    const succeeded = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 409);

    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(23);

    const catalog = await request(app).get('/api/tickets').expect(200);
    const frontRow = catalog.body.tiers.find((t: { id: string }) => t.id === 'FRONT_ROW');
    expect(frontRow.availableQuantity).toBe(1);
  });

  it('rolls back all tiers atomically if one tier in a multi-tier booking has insufficient inventory', async () => {
    await request(app)
      .post('/api/demo/reset')
      .send({ capacities: { VIP: 5, FRONT_ROW: 5, GA: 1 } })
      .expect(200);

    const res = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'atomic-rollback-1')
      .send({
        userName: 'Maria Silva',
        userCountry: 'Brazil',
        items: [
          { tierId: 'VIP', quantity: 2 },
          { tierId: 'GA', quantity: 3 },
        ],
        paymentMode: 'success',
      })
      .expect(409);

    expect(res.body.error.code).toBe('INSUFFICIENT_INVENTORY');

    const catalog = await request(app).get('/api/tickets').expect(200);
    const vip = catalog.body.tiers.find((t: { id: string }) => t.id === 'VIP');
    const ga = catalog.body.tiers.find((t: { id: string }) => t.id === 'GA');
    expect(vip.availableQuantity).toBe(5);
    expect(ga.availableQuantity).toBe(1);
  });

  it('releases reserved tickets back to inventory when simulated payment fails', async () => {
    await request(app)
      .post('/api/demo/reset')
      .send({ capacities: { VIP: 1, FRONT_ROW: 5, GA: 10 } })
      .expect(200);

    const failedRes = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'pay-fail-1')
      .send({
        userName: 'Liam OConnor',
        userCountry: 'Ireland',
        items: [{ tierId: 'VIP', quantity: 1 }],
        paymentMode: 'fail',
      })
      .expect(402);

    expect(failedRes.body.booking.status).toBe('FAILED');
    expect(failedRes.body.booking.failureReason).toContain('declined');

    const retryBuyerRes = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'pay-succeed-after-fail')
      .send({
        userName: 'Priya Patel',
        userCountry: 'India',
        items: [{ tierId: 'VIP', quantity: 1 }],
        paymentMode: 'success',
      })
      .expect(201);

    expect(retryBuyerRes.body.booking.status).toBe('CONFIRMED');
  });

  it('enforces Idempotency-Key: replays completed bookings, blocks in-flight duplicates, and rejects payload tampering', async () => {
    const payload = {
      userName: 'Lucas Meyer',
      userCountry: 'Germany',
      items: [{ tierId: 'VIP', quantity: 2 }],
      paymentMode: 'success',
    };

    const [first, second] = await Promise.all([
      request(app).post('/api/bookings').set('Idempotency-Key', 'idem-double-click').send(payload),
      request(app).post('/api/bookings').set('Idempotency-Key', 'idem-double-click').send(payload),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);

    const replay = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'idem-double-click')
      .send(payload)
      .expect(200);

    const createdBooking = first.status === 201 ? first.body.booking : second.body.booking;
    expect(replay.body.booking.id).toBe(createdBooking.id);
    expect(replay.body.booking.idempotentReplay).toBe(true);

    const catalog = await request(app).get('/api/tickets').expect(200);
    const vip = catalog.body.tiers.find((t: { id: string }) => t.id === 'VIP');
    expect(vip.availableQuantity).toBe(18);

    const tampered = await request(app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'idem-double-click')
      .send({ ...payload, items: [{ tierId: 'VIP', quantity: 5 }] })
      .expect(422);

    expect(tampered.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
  });

  it('reclaims inventory from abandoned PENDING holds once expires_at elapses', async () => {
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    store.db.prepare(`UPDATE ticket_tiers SET available_quantity = 19 WHERE id = 'VIP'`).run();
    store.db
      .prepare(
        `INSERT INTO bookings (
          id, idempotency_key, request_hash, user_name, user_country,
          status, currency, total_cents, created_at, updated_at, expires_at
        ) VALUES ('BK-CRASHED', 'crashed-key', 'hash', 'Ghost User', 'USA', 'PENDING', 'USD', 10000, ?, ?, ?)`
      )
      .run(pastIso, pastIso, pastIso);
    store.db
      .prepare(
        `INSERT INTO booking_items (booking_id, tier_id, quantity, unit_price_cents)
         VALUES ('BK-CRASHED', 'VIP', 1, 10000)`
      )
      .run();

    const catalog = await request(app).get('/api/tickets').expect(200);
    const vip = catalog.body.tiers.find((t: { id: string }) => t.id === 'VIP');
    expect(vip.availableQuantity).toBe(20);

    const expiredBooking = await service.getBookingById('BK-CRASHED');
    expect(expiredBooking.status).toBe('EXPIRED');
  });

  it('releases inventory safely if the payment gateway throws an unexpected runtime error', async () => {
    const crashingGateway: PaymentGateway = {
      async charge(_req: PaymentRequest): Promise<PaymentResult> {
        throw new Error('Upstream gateway 503');
      },
    };
    const ctx = await createTestContext({ paymentGateway: crashingGateway });

    const res = await request(ctx.app)
      .post('/api/bookings')
      .set('Idempotency-Key', 'gateway-crash-1')
      .send({
        userName: 'Test User',
        userCountry: 'UK',
        items: [{ tierId: 'GA', quantity: 4 }],
      })
      .expect(402);

    expect(res.body.booking.status).toBe('FAILED');
    expect(res.body.booking.failureReason).toContain('Upstream gateway 503');

    const catalog = await request(ctx.app).get('/api/tickets').expect(200);
    const ga = catalog.body.tiers.find((t: { id: string }) => t.id === 'GA');
    expect(ga.availableQuantity).toBe(150);
  });

  it('validates invalid booking payloads with 400 Bad Request', async () => {
    await request(app)
      .post('/api/bookings')
      .send({
        userName: '',
        userCountry: 'USA',
        items: [{ tierId: 'VIP', quantity: 0 }],
      })
      .expect(400);

    await request(app)
      .post('/api/bookings')
      .send({
        userName: 'Alice',
        userCountry: 'USA',
        items: [],
      })
      .expect(400);
  });
});
