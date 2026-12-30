import type {
  Booking,
  BookingApiResponse,
  CatalogResponse,
  CreateBookingPayload,
  TierId,
} from './types';

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? '/api';

export function getCatalogStreamUrl(): string {
  return `${API_BASE}/tickets/stream`;
}

export async function fetchCatalog(): Promise<CatalogResponse> {
  const res = await fetch(`${API_BASE}/tickets`);
  if (!res.ok) {
    throw new Error(`Failed to load ticket catalog (HTTP ${res.status})`);
  }
  return res.json();
}

export async function fetchBookings(limit = 30): Promise<Booking[]> {
  const res = await fetch(`${API_BASE}/bookings?limit=${limit}`);
  if (!res.ok) {
    throw new Error(`Failed to load bookings (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { bookings: Booking[] };
  return data.bookings;
}

export async function createBooking(
  payload: CreateBookingPayload,
  idempotencyKey: string
): Promise<BookingApiResponse> {
  const res = await fetch(`${API_BASE}/bookings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(payload),
  });

  const body = (await res.json().catch(() => ({}))) as {
    booking?: Booking;
    error?: { code: string; message: string };
  };

  return {
    ok: res.ok,
    status: res.status,
    booking: body.booking,
    error: body.error,
  };
}

export async function resetDemoInventory(
  capacities?: Partial<Record<TierId, number>>
): Promise<CatalogResponse> {
  const res = await fetch(`${API_BASE}/demo/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(capacities ? { capacities } : {}),
  });
  if (!res.ok) {
    throw new Error(`Failed to reset inventory (HTTP ${res.status})`);
  }
  return res.json();
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatUsd(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
  }).format(cents / 100);
}
