import { z } from 'zod';
import type { CreateBookingInput, TierId } from './types.js';
import { ValidationError } from './types.js';

const TIER_IDS = ['VIP', 'FRONT_ROW', 'GA'] as const;
const PAYMENT_MODES = ['success', 'fail', 'random'] as const;

export const createBookingSchema = z.object({
  userName: z
    .string()
    .trim()
    .min(1, 'User name is required')
    .max(100, 'User name must be 100 characters or fewer'),
  userCountry: z
    .string()
    .trim()
    .min(2, 'Country is required')
    .max(80, 'Country must be 80 characters or fewer'),
  items: z
    .array(
      z.object({
        tierId: z.enum(TIER_IDS),
        quantity: z
          .number()
          .int('Quantity must be a whole number')
          .min(1, 'Quantity must be at least 1')
          .max(50, 'Maximum 50 tickets per tier per booking'),
      })
    )
    .min(1, 'Select at least one ticket tier to book'),
  paymentMode: z.enum(PAYMENT_MODES).optional().default('success'),
});

/**
 * Validates and normalizes a booking payload.
 *
 * NORMALIZATION FOR CONCURRENCY SAFETY:
 * 1. Duplicate tier entries in the same request are merged (e.g., two VIP lines -> one summed line).
 * 2. Items are sorted by `tierId` in a canonical deterministic order (`FRONT_ROW`, `GA`, `VIP`).
 *    Sorting guarantees that if two transactions both lock multiple tiers (e.g., VIP + GA),
 *    they always acquire row locks in the exact same order, preventing circular-wait DEADLOCKS
 *    (critical when running on PostgreSQL with `SELECT ... FOR UPDATE`).
 */
export function parseCreateBookingInput(raw: unknown): CreateBookingInput {
  const parsed = createBookingSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ValidationError('Invalid booking request', parsed.error.flatten());
  }

  // Merge duplicate tiers if the client sent the same tierId twice
  const merged = new Map<TierId, number>();
  for (const item of parsed.data.items) {
    merged.set(item.tierId, (merged.get(item.tierId) ?? 0) + item.quantity);
  }

  // Canonical sort order prevents deadlocks in multi-row locking stores (Postgres)
  const sortedItems = Array.from(merged.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tierId, quantity]) => ({ tierId, quantity }));

  return {
    userName: parsed.data.userName,
    userCountry: parsed.data.userCountry,
    items: sortedItems,
    paymentMode: parsed.data.paymentMode,
  };
}
