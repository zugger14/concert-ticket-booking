import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.js';
import { BookingService } from '../bookingService.js';
import { InventoryEventBus } from '../events.js';
import { SimulatedPaymentGateway } from '../payment.js';
import { SqliteBookingStore } from '../stores/sqliteStore.js';
import type { CatalogResponse, TierId } from '../types.js';

/**
 * HTTP Concurrency & Latency Benchmark Script (`npm run load-test`)
 *
 * Fires 200 simultaneous HTTP POST /api/bookings requests against the API:
 * - 100 buyers racing for 10 VIP tickets
 * -  50 buyers racing for 20 Front Row tickets
 * -  50 buyers racing for 50 GA tickets
 *
 * Verifies:
 * 1. Exact inventory conservation (0 double-bookings, 0 overselling)
 * 2. Zero 5xx server errors under burst contention
 * 3. Measured p50 / p95 / p99 booking request latencies (target p95 < 500ms)
 *
 * Usage:
 *   npm run load-test                            # Spins up an ephemeral local server
 *   API_URL=http://localhost:4000 npm run load-test  # Benchmarks your running server (SQLite or Postgres)
 */

interface LoadJob {
  tierId: TierId;
  userName: string;
  userCountry: string;
}

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.ceil((p / 100) * sortedValues.length) - 1
  );
  return sortedValues[Math.max(0, idx)];
}

async function run() {
  const externalApiUrl = process.env.API_URL?.replace(/\/$/, '');
  let baseUrl = externalApiUrl ?? '';
  let cleanup: (() => Promise<void>) | null = null;

  if (!externalApiUrl) {
    process.env.NODE_ENV = 'test'; // Keep benchmark stdout crisp
    const store = new SqliteBookingStore(':memory:');
    await store.init();
    const eventBus = new InventoryEventBus();
    const paymentGateway = new SimulatedPaymentGateway(40, 100);
    const service = new BookingService(store, paymentGateway, { eventBus });
    const app = createApp(service, eventBus);

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', 511, () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    cleanup = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    };
  }

  try {
    const capacities: Record<TierId, number> = { VIP: 10, FRONT_ROW: 20, GA: 50 };
    const totalCapacity = capacities.VIP + capacities.FRONT_ROW + capacities.GA;

    const resetRes = await fetch(`${baseUrl}/api/demo/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capacities }),
    });
    if (!resetRes.ok) {
      throw new Error(`Failed to reset inventory at ${baseUrl} (HTTP ${resetRes.status})`);
    }

    const countries = ['USA', 'Japan', 'Germany', 'India', 'Brazil', 'UK', 'Canada', 'Australia'];
    const jobs: LoadJob[] = [
      ...Array.from({ length: 100 }, (_, i) => ({
        tierId: 'VIP' as const,
        userName: `VIP-Buyer-${i + 1}`,
        userCountry: countries[i % countries.length],
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        tierId: 'FRONT_ROW' as const,
        userName: `FrontRow-Buyer-${i + 1}`,
        userCountry: countries[i % countries.length],
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        tierId: 'GA' as const,
        userName: `GA-Buyer-${i + 1}`,
        userCountry: countries[i % countries.length],
      })),
    ];

    const CONCURRENCY = Number(process.env.CONCURRENCY ?? 50);

    console.log(`\nRunning concurrency load test against ${baseUrl}`);
    console.log(
      `Inventory: VIP=${capacities.VIP}, FRONT_ROW=${capacities.FRONT_ROW}, GA=${capacities.GA} (total=${totalCapacity})`
    );
    console.log(
      `Firing ${jobs.length} POST /api/bookings requests across ${CONCURRENCY} concurrent workers...\n`
    );

    // Shuffle jobs so VIP, Front Row, and GA requests interleave realistically
    for (let i = jobs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [jobs[i], jobs[j]] = [jobs[j], jobs[i]];
    }

    const suiteStart = performance.now();
    const results: Array<{ tierId: TierId; status: number; latencyMs: number }> = [];
    let cursor = 0;

    async function worker() {
      while (cursor < jobs.length) {
        const index = cursor++;
        const job = jobs[index];
        const start = performance.now();
        const res = await fetch(`${baseUrl}/api/bookings`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
          },
          body: JSON.stringify({
            userName: job.userName,
            userCountry: job.userCountry,
            items: [{ tierId: job.tierId, quantity: 1 }],
            paymentMode: 'success',
          }),
        });
        const latencyMs = performance.now() - start;
        await res.text();
        results.push({ tierId: job.tierId, status: res.status, latencyMs });
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, () => worker()));
    const totalElapsedMs = performance.now() - suiteStart;

    const catalogRes = await fetch(`${baseUrl}/api/tickets`);
    const catalog = (await catalogRes.json()) as CatalogResponse;

    const confirmed = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    const serverErrors = results.filter((r) => r.status >= 500);
    const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);

    const p50 = percentile(latencies, 50);
    const p95 = percentile(latencies, 95);
    const p99 = percentile(latencies, 99);

    console.log('=== Concurrency & Correctness Audit ===');
    console.log(`Total Requests:    ${results.length}`);
    console.log(`Confirmed (201):   ${confirmed.length} (expected ${totalCapacity})`);
    console.log(`Conflicts (409):   ${conflicts.length} (expected ${results.length - totalCapacity})`);
    console.log(`Server Errors 5xx: ${serverErrors.length}`);
    console.log(`Remaining Stock:   ${catalog.summary.totalAvailable} (expected 0)`);
    console.log(`Oversold Count:    ${Math.max(0, confirmed.length - totalCapacity)}`);

    console.log('\n=== Latency Distribution ===');
    console.log(`Wall-clock burst:  ${totalElapsedMs.toFixed(1)} ms`);
    console.log(`Min:               ${latencies[0].toFixed(1)} ms`);
    console.log(`p50:               ${p50.toFixed(1)} ms`);
    console.log(`p95:               ${p95.toFixed(1)} ms  (target < 500 ms)`);
    console.log(`p99:               ${p99.toFixed(1)} ms`);
    console.log(`Max:               ${latencies[latencies.length - 1].toFixed(1)} ms\n`);

    const passed =
      confirmed.length === totalCapacity &&
      conflicts.length === results.length - totalCapacity &&
      serverErrors.length === 0 &&
      catalog.summary.totalAvailable === 0 &&
      p95 < 500;

    if (!passed) {
      console.error('LOAD TEST ASSERTION FAILED!');
      process.exitCode = 1;
    } else {
      console.log('PASS: Zero double-bookings, zero 5xx errors, p95 < 500ms!');
    }
  } finally {
    if (cleanup) {
      await cleanup();
    }
  }
}

void run();
