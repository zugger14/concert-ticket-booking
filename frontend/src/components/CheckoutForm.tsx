import type { FormEvent, RefObject } from 'react';
import { formatUsd } from '../api';
import type { PaymentSimulationMode, TicketTier, TierId } from '../types';

const GLOBAL_COUNTRIES = [
  'United States',
  'United Kingdom',
  'Japan',
  'India',
  'Germany',
  'Brazil',
  'Canada',
  'Australia',
  'Singapore',
  'Nigeria',
  'France',
  'South Korea',
  'Mexico',
];

const MOCK_USERS = [
  { name: 'Aiko Tanaka', country: 'Japan' },
  { name: 'Carlos Mendes', country: 'Brazil' },
  { name: 'Maya Lin', country: 'United States' },
  { name: 'Priya Sharma', country: 'India' },
];

export interface ReplayableBooking {
  idempotencyKey: string;
  userName: string;
  userCountry: string;
  items: Array<{ tierId: TierId; quantity: number }>;
  paymentMode: PaymentSimulationMode;
}

export interface FeedbackMessage {
  kind: 'success' | 'danger' | 'warn';
  title: string;
  body: string;
  replayableBooking?: ReplayableBooking;
}

interface CheckoutFormProps {
  nameInputRef: RefObject<HTMLInputElement | null>;
  userName: string;
  userCountry: string;
  paymentMode: PaymentSimulationMode;
  selectedItems: Array<{ tier: TicketTier; quantity: number }>;
  totalSelectedCount: number;
  totalCents: number;
  idempotencyKey: string;
  submitting: boolean;
  loading: boolean;
  feedback: FeedbackMessage | null;
  onChangeUserName: (name: string) => void;
  onChangeUserCountry: (country: string) => void;
  onChangePaymentMode: (mode: PaymentSimulationMode) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onReplayIdempotent: (replayData: ReplayableBooking) => void;
}

export function CheckoutForm({
  nameInputRef,
  userName,
  userCountry,
  paymentMode,
  selectedItems,
  totalSelectedCount,
  totalCents,
  idempotencyKey,
  submitting,
  loading,
  feedback,
  onChangeUserName,
  onChangeUserCountry,
  onChangePaymentMode,
  onSubmit,
  onReplayIdempotent,
}: CheckoutFormProps) {
  return (
    <section className="panel" aria-labelledby="checkout-heading">
      <h2 id="checkout-heading">2. Global Buyer Checkout</h2>
      <p className="panel-subtitle">
        Users are mocked for this demo — pick a quick preset or enter any global buyer.
      </p>

      <div className="quick-users" role="group" aria-label="Mock user presets">
        {MOCK_USERS.map((preset) => (
          <button
            key={preset.name}
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              onChangeUserName(preset.name);
              onChangeUserCountry(preset.country);
            }}
          >
            {preset.name.split(' ')[0]} ({preset.country})
          </button>
        ))}
      </div>

      <form aria-labelledby="checkout-heading" onSubmit={onSubmit} noValidate>
        <div className="field">
          <label htmlFor="buyer-name">
            Full Name <span aria-hidden="true">*</span>
          </label>
          <input
            ref={nameInputRef}
            id="buyer-name"
            name="userName"
            type="text"
            autoComplete="name"
            required
            value={userName}
            onChange={(e) => onChangeUserName(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="buyer-country">Country / Region</label>
          <select
            id="buyer-country"
            name="userCountry"
            value={userCountry}
            onChange={(e) => onChangeUserCountry(e.target.value)}
          >
            {GLOBAL_COUNTRIES.map((country) => (
              <option key={country} value={country}>
                {country}
              </option>
            ))}
          </select>
          <span className="field-hint">
            Global buyers are supported worldwide; all totals are charged in USD.
          </span>
        </div>

        <fieldset className="radio-group">
          <legend>Simulated Payment Outcome</legend>
          <div className="radio-option">
            <input
              id="pay-success"
              type="radio"
              name="paymentMode"
              value="success"
              checked={paymentMode === 'success'}
              onChange={() => onChangePaymentMode('success')}
            />
            <label htmlFor="pay-success">Always succeed (confirm booking)</label>
          </div>
          <div className="radio-option">
            <input
              id="pay-fail"
              type="radio"
              name="paymentMode"
              value="fail"
              checked={paymentMode === 'fail'}
              onChange={() => onChangePaymentMode('fail')}
            />
            <label htmlFor="pay-fail">Always fail (test inventory rollback)</label>
          </div>
          <div className="radio-option">
            <input
              id="pay-random"
              type="radio"
              name="paymentMode"
              value="random"
              checked={paymentMode === 'random'}
              onChange={() => onChangePaymentMode('random')}
            />
            <label htmlFor="pay-random">Random (70% success / 30% decline)</label>
          </div>
        </fieldset>

        <div className="order-summary" aria-label="Order summary">
          {selectedItems.length === 0 ? (
            <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: '0.9rem' }}>
              No tickets selected yet. Use the + buttons on the left to add tickets.
            </p>
          ) : (
            <>
              {selectedItems.map(({ tier, quantity }) => (
                <div key={tier.id} className="summary-line">
                  <span>
                    {quantity} × {tier.name} ({formatUsd(tier.priceCents)})
                  </span>
                  <span>{formatUsd(tier.priceCents * quantity)}</span>
                </div>
              ))}
              <div className="summary-total">
                <span>Total ({totalSelectedCount} tickets)</span>
                <span>{formatUsd(totalCents)} USD</span>
              </div>
            </>
          )}
        </div>

        <div className="idem-bar">
          Idempotency-Key: <code>{idempotencyKey}</code>
        </div>

        <button
          type="submit"
          className="btn btn-primary submit-btn"
          disabled={submitting || loading}
        >
          {submitting
            ? 'Reserving & Processing Payment...'
            : totalSelectedCount > 0
              ? `Book ${totalSelectedCount} Ticket${totalSelectedCount > 1 ? 's' : ''} — ${formatUsd(totalCents)}`
              : 'Book Selected Tickets'}
        </button>
      </form>

      <div aria-live="polite" aria-atomic="true">
        {feedback && (
          <div
            role={feedback.kind === 'danger' ? 'alert' : 'status'}
            className={`banner banner-${feedback.kind}`}
          >
            <strong>{feedback.title}</strong>
            <p style={{ margin: '0.35rem 0 0' }}>{feedback.body}</p>
            {feedback.replayableBooking && (
              <div className="banner-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={submitting}
                  onClick={() => onReplayIdempotent(feedback.replayableBooking!)}
                >
                  Test Idempotent Retry (Same Key)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
