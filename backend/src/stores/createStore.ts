import { PostgresBookingStore } from './postgresStore.js';
import { SqliteBookingStore } from './sqliteStore.js';
import type { BookingStore } from './types.js';

export interface CreateStoreOptions {
  databaseUrl?: string;
  sqlitePath: string;
}

/**
 * Selects PostgreSQL when `DATABASE_URL` is configured (e.g., Docker Compose or production),
 * otherwise defaults to zero-config local SQLite (`node:sqlite`).
 */
export async function createBookingStore(options: CreateStoreOptions): Promise<BookingStore> {
  const store: BookingStore = options.databaseUrl
    ? new PostgresBookingStore(options.databaseUrl)
    : new SqliteBookingStore(options.sqlitePath);

  await store.init();
  return store;
}
