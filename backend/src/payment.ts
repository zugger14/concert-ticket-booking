import crypto from 'node:crypto';
import type { PaymentSimulationMode } from './types.js';

export interface PaymentRequest {
  bookingId: string;
  amountCents: number;
  currency: 'USD';
  userName: string;
  userCountry: string;
  mode: PaymentSimulationMode;
}

export interface PaymentResult {
  success: boolean;
  paymentReference: string | null;
  failureReason: string | null;
  latencyMs: number;
}

/**
 * Simulates an external payment gateway (e.g., Stripe / Adyen).
 *
 * WHY ASYNC LATENCY MATTERS FOR CONCURRENCY:
 * Real payment providers take 100ms–2000ms over the network.
 * This simulated delay intentionally yields to the Node.js event loop so that
 * concurrent booking requests overlap in time — proving our system prevents
 * double-booking WITHOUT holding a database lock during external I/O.
 */
export interface PaymentGateway {
  charge(request: PaymentRequest): Promise<PaymentResult>;
}

export class SimulatedPaymentGateway implements PaymentGateway {
  constructor(
    private readonly minLatencyMs = 60,
    private readonly maxLatencyMs = 150
  ) {}

  async charge(request: PaymentRequest): Promise<PaymentResult> {
    const latencyMs =
      this.minLatencyMs +
      Math.floor(Math.random() * Math.max(1, this.maxLatencyMs - this.minLatencyMs));

    await new Promise((resolve) => setTimeout(resolve, latencyMs));

    const shouldSucceed =
      request.mode === 'success'
        ? true
        : request.mode === 'fail'
          ? false
          : Math.random() >= 0.3; // 70% success rate in random mode

    if (shouldSucceed) {
      return {
        success: true,
        paymentReference: `PAY-${crypto.randomBytes(6).toString('hex').toUpperCase()}`,
        failureReason: null,
        latencyMs,
      };
    }

    return {
      success: false,
      paymentReference: null,
      failureReason: 'Simulated payment declined by card issuer',
      latencyMs,
    };
  }
}
