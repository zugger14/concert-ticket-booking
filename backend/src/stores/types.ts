import type {
  Booking,
  CatalogResponse,
  CreateBookingInput,
  TierId,
} from '../types.js';

export interface TierSeedConfig {
  id: TierId;
  name: string;
  description: string;
  priceCents: number;
  totalQuantity: number;
}

export const EVENT_METADATA = {
  id: 'evt-global-live-2027',
  name: 'Global Horizons World Tour — Live in Concert',
  venue: 'Metropolis Arena (Worldwide Broadcast & In-Person)',
  dateIso: '2027-06-18T19:30:00.000Z',
  currency: 'USD' as const,
};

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

export interface ReservedItem {
  tierId: TierId;
  tierName: string;
  quantity: number;
  unitPriceCents: number;
}

export type ReservePhase1Result =
  | {
      kind: 'REPLAY';
      booking: Booking;
    }
  | {
      kind: 'RESERVED';
      bookingId: string;
      totalCents: number;
      reservedItems: ReservedItem[];
    };

export interface FinalizePaymentOutcome {
  success: boolean;
  paymentReference: string | null;
  failureReason: string | null;
}

/**
 * Transactional storage abstraction.
 *
 * Allows the exact same 3-phase `BookingService` concurrency flow to run on:
 * - `SqliteBookingStore` (zero-config local default via Node's built-in `node:sqlite`)
 * - `PostgresBookingStore` (production relational store via `pg` Pool when `DATABASE_URL` is set)
 */
export interface BookingStore {
  readonly engine: 'sqlite' | 'postgres';
  init(): Promise<void>;
  getCatalog(): Promise<CatalogResponse>;
  listBookings(limit: number): Promise<Booking[]>;
  getBookingById(bookingId: string): Promise<Booking>;
  releaseExpiredHolds(nowIso?: string): Promise<number>;
  reserveTicketsPhase1(params: {
    input: CreateBookingInput;
    idempotencyKey: string;
    requestHash: string;
    holdTtlMs: number;
  }): Promise<ReservePhase1Result>;
  finalizeBookingPhase3(params: {
    bookingId: string;
    reservedItems: ReservedItem[];
    outcome: FinalizePaymentOutcome;
  }): Promise<Booking>;
  resetDemoState(customCapacities?: Partial<Record<TierId, number>>): Promise<CatalogResponse>;
  close(): Promise<void>;
}
