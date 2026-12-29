import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { BookingService } from './bookingService.js';
import { createDatabase } from './db.js';
import { SimulatedPaymentGateway } from './payment.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 4000);
const DB_PATH = process.env.DB_PATH ?? path.resolve(__dirname, '../data/tickets.db');
const HOLD_TTL_MS = Number(process.env.HOLD_TTL_MS ?? 5 * 60 * 1000);

const db = createDatabase(DB_PATH);
const paymentGateway = new SimulatedPaymentGateway(80, 180);
const bookingService = new BookingService(db, paymentGateway, { holdTtlMs: HOLD_TTL_MS });
const app = createApp(bookingService);

// Background reaper periodically reclaims abandoned PENDING holds (e.g., after a process crash).
const reaperInterval = setInterval(() => {
  try {
    const released = bookingService.releaseExpiredHolds();
    if (released > 0) {
      console.log(`[HoldReaper] Released ${released} expired booking hold(s).`);
    }
  } catch (err) {
    console.error('[HoldReaper] Failed to sweep expired holds:', err);
  }
}, 30_000);
reaperInterval.unref();

const server = app.listen(PORT, () => {
  console.log(`Ticket Booking API listening on http://localhost:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);
});

function shutdown(signal: string) {
  console.log(`Received ${signal}. Shutting down gracefully...`);
  clearInterval(reaperInterval);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
