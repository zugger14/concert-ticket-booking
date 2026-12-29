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
  idempotentReplay?: boolean;
}

export interface CreateBookingPayload {
  userName: string;
  userCountry: string;
  items: Array<{ tierId: TierId; quantity: number }>;
  paymentMode: PaymentSimulationMode;
}

export interface BookingApiResponse {
  ok: boolean;
  status: number;
  booking?: Booking;
  error?: {
    code: string;
    message: string;
  };
}
