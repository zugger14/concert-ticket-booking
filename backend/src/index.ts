import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { BookingService } from './bookingService.js';
import { InventoryEventBus } from './events.js';
import { SimulatedPaymentGateway } from './payment.js';
import { createBookingStore } from './stores/createStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = process.env.DB_PATH ?? path.resolve(__dirname, '../data/tickets.db');
const DATABASE_URL = process.env.DATABASE_URL;
const HOLD_TTL_MS = Number(process.env.HOLD_TTL_MS ?? 5 * 60 * 1000);

async function main() {
  const store = await createBookingStore({
    databaseUrl: DATABASE_URL,
    sqlitePath: DB_PATH,
  });

  const eventBus = new InventoryEventBus();
  const paymentGateway = new SimulatedPaymentGateway(80, 180);
  const bookingService = new BookingService(store, paymentGateway, {
    holdTtlMs: HOLD_TTL_MS,
    eventBus,
  });
  const app = createApp(bookingService, eventBus);

  // Background reaper periodically reclaims abandoned PENDING holds (e.g., after a process crash).
  const reaperInterval = setInterval(() => {
    void bookingService
      .releaseExpiredHolds()
      .then((released) => {
        if (released > 0) {
          console.log(`[HoldReaper] Released ${released} expired booking hold(s).`);
        }
      })
      .catch((err) => {
        console.error('[HoldReaper] Failed to sweep expired holds:', err);
      });
  }, 30_000);
  reaperInterval.unref();

  const server = app.listen(PORT, () => {
    console.log(`Ticket Booking API listening on http://localhost:${PORT}`);
    console.log(
      store.engine === 'postgres'
        ? 'Storage engine: PostgreSQL (DATABASE_URL)'
        : `Storage engine: SQLite (${DB_PATH})`
    );
  });

  function shutdown(signal: string) {
    console.log(`Received ${signal}. Shutting down gracefully...`);
    clearInterval(reaperInterval);
    server.close(() => {
      void store.close().finally(() => process.exit(0));
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((err) => {
  console.error('Failed to start Ticket Booking API:', err);
  process.exit(1);
});
