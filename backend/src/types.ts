/**
 * Core domain types for the Concert Ticket Booking System.
 *
 * Monetary values are stored as integer cents (`priceCents`, `totalCents`)
 * to avoid IEEE-754 floating-point rounding bugs (e.g., 0.1 + 0.2 !== 0.3).
 * All prices are displayed in USD for global users.
 */

export type TierId = 'VIP' | 'FRONT_ROW' | 'GA';

export type BookingStatus = 'PENDING' | 'CONFIRMED' | 'FAILED' | 'EXPIRED';

export type PaymentSimulationMode = 'success' | 'fail' | 'random';

export interface TicketTier {
  id: TierId;
  name: string;
  description: string;
  priceCents: number;
  priceUsd: number;
  totalQuantity: number;
  availableQuantity: number;
  reservedOrSoldQuantity: number;
  updatedAt: string;
}

export interface BookingItemInput {
  tierId: TierId;
  quantity: number;
}

export interface CreateBookingInput {
  userName: string;
  userCountry: string;
  items: BookingItemInput[];
  paymentMode?: PaymentSimulationMode;
}

export interface BookingItem {
  tierId: TierId;
  tierName: string;
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
}

export interface Booking {
  id: string;
  idempotencyKey: string;
  userName: string;
  userCountry: string;
  status: BookingStatus;
  currency: 'USD';
  totalCents: number;
  totalUsd: number;
  paymentReference: string | null;
  failureReason: string | null;
  items: BookingItem[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** True when this response was served from an earlier request with the same Idempotency-Key */
  idempotentReplay?: boolean;
}

export interface CatalogResponse {
  event: {
    id: string;
    name: string;
    venue: string;
    dateIso: string;
    currency: 'USD';
  };
  tiers: TicketTier[];
  summary: {
    totalCapacity: number;
    totalAvailable: number;
    totalSold: number;
  };
}

/**
 * Typed domain errors so HTTP handlers can map business failures
 * cleanly to semantic HTTP status codes (400, 404, 409, 422).
 */
export class AppError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class InsufficientInventoryError extends AppError {
  constructor(tierId: string, requested: number, available: number) {
    super(
      `Not enough ${tierId} tickets available (requested ${requested}, available ${available}).`,
      409,
      'INSUFFICIENT_INVENTORY',
      { tierId, requested, available }
    );
  }
}

export class IdempotencyConflictError extends AppError {
  constructor(message: string, statusCode = 409, code = 'IDEMPOTENCY_CONFLICT') {
    super(message, statusCode, code);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 400, 'VALIDATION_ERROR', details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(message, 404, 'NOT_FOUND');
  }
}
