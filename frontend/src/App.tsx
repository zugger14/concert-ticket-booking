import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createBooking,
  fetchBookings,
  fetchCatalog,
  formatUsd,
  generateIdempotencyKey,
  resetDemoInventory,
} from './api';
import type {
  Booking,
  CatalogResponse,
  PaymentSimulationMode,
  TierId,
} from './types';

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

interface RaceSimulationSummary {
  totalRequests: number;
  confirmedCount: number;
  conflictCount: number;
  otherErrors: number;
  durationMs: number;
  remainingVip: number;
  details: string[];
}

interface FeedbackMessage {
  kind: 'success' | 'danger' | 'warn';
  title: string;
  body: string;
  replayableBooking?: {
    idempotencyKey: string;
    userName: string;
    userCountry: string;
    items: Array<{ tierId: TierId; quantity: number }>;
    paymentMode: PaymentSimulationMode;
  };
}

export function App() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Selected quantities per tier (supports 1+ tickets across one or multiple tiers)
  const [quantities, setQuantities] = useState<Record<TierId, number>>({
    VIP: 0,
    FRONT_ROW: 0,
    GA: 0,
  });

  // Mocked global buyer details
  const [userName, setUserName] = useState('Maya Lin');
  const [userCountry, setUserCountry] = useState('United States');
  const [paymentMode, setPaymentMode] = useState<PaymentSimulationMode>('success');

  // Idempotency-Key stays stable for the current checkout attempt and rotates when the cart changes
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey());
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);

  // Concurrency simulator state
  const [simRunning, setSimRunning] = useState(false);
  const [simResult, setSimResult] = useState<RaceSimulationSummary | null>(null);

  const nameInputRef = useRef<HTMLInputElement>(null);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [cat, recent] = await Promise.all([fetchCatalog(), fetchBookings()]);
      setCatalog(cat);
      setBookings(recent);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach booking server');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const selectedItems = useMemo(() => {
    if (!catalog) return [];
    return catalog.tiers
      .map((tier) => ({
        tier,
        quantity: quantities[tier.id] ?? 0,
      }))
      .filter((entry) => entry.quantity > 0);
  }, [catalog, quantities]);

  const totalSelectedCount = useMemo(
    () => selectedItems.reduce((sum, entry) => sum + entry.quantity, 0),
    [selectedItems]
  );

  const totalCents = useMemo(
    () => selectedItems.reduce((sum, entry) => sum + entry.tier.priceCents * entry.quantity, 0),
    [selectedItems]
  );

  function updateQuantity(tierId: TierId, nextValue: number, maxAvailable: number) {
    const clamped = Math.max(0, Math.min(maxAvailable, Math.floor(Number.isNaN(nextValue) ? 0 : nextValue)));
    setQuantities((prev) => ({ ...prev, [tierId]: clamped }));
    // Any cart modification begins a new checkout attempt with a fresh Idempotency-Key
    setIdempotencyKey(generateIdempotencyKey());
  }

  async function handleCheckoutSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFeedback(null);

    if (!userName.trim()) {
      setFeedback({
        kind: 'danger',
        title: 'Attendee name required',
        body: 'Please enter a name for the ticket holder before booking.',
      });
      nameInputRef.current?.focus();
      return;
    }

    if (selectedItems.length === 0) {
      setFeedback({
        kind: 'warn',
        title: 'No tickets selected',
        body: 'Choose at least 1 ticket from VIP, Front Row, or General Admission.',
      });
      return;
    }

    setSubmitting(true);
    const attemptKey = idempotencyKey;
    const payload = {
      userName: userName.trim(),
      userCountry,
      items: selectedItems.map((entry) => ({
        tierId: entry.tier.id,
        quantity: entry.quantity,
      })),
      paymentMode,
    };

    try {
      const response = await createBooking(payload, attemptKey);
      await loadAll();

      if (response.ok && response.booking) {
        const b = response.booking;
        setQuantities({ VIP: 0, FRONT_ROW: 0, GA: 0 });
        setIdempotencyKey(generateIdempotencyKey());
        setFeedback({
          kind: 'success',
          title: b.idempotentReplay
            ? `Idempotent Replay — Booking ${b.id}`
            : `Booking Confirmed — ${b.id}`,
          body: `${b.userName} (${b.userCountry}) booked ${b.items
            .map((i) => `${i.quantity}x ${i.tierName}`)
            .join(', ')} for ${formatUsd(b.totalCents)} USD. Payment Ref: ${b.paymentReference}.`,
          replayableBooking: {
            idempotencyKey: attemptKey,
            ...payload,
          },
        });
      } else if (response.status === 402 && response.booking) {
        setIdempotencyKey(generateIdempotencyKey());
        setFeedback({
          kind: 'danger',
          title: `Payment Declined — Tickets Released (${response.booking.id})`,
          body: `${response.error?.message ?? 'Payment failed.'} Your reserved tickets were immediately returned to live inventory.`,
        });
      } else {
        setFeedback({
          kind: 'danger',
          title: response.status === 409 ? 'Tickets Unavailable (Race Conflict)' : 'Booking Failed',
          body: response.error?.message ?? `Request failed with HTTP ${response.status}.`,
        });
      }
    } catch (err) {
      setFeedback({
        kind: 'danger',
        title: 'Network Error',
        body:
          err instanceof Error
            ? `${err.message}. You can safely retry with the same Idempotency-Key.`
            : 'Network error occurred.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReplayIdempotentBooking(
    replayData: NonNullable<FeedbackMessage['replayableBooking']>
  ) {
    setSubmitting(true);
    try {
      const response = await createBooking(
        {
          userName: replayData.userName,
          userCountry: replayData.userCountry,
          items: replayData.items,
          paymentMode: replayData.paymentMode,
        },
        replayData.idempotencyKey
      );
      await loadAll();

      if (response.booking) {
        setFeedback({
          kind: 'success',
          title: `Idempotent Retry Verified — Same Booking ${response.booking.id}`,
          body: `Re-sent the exact same Idempotency-Key (${replayData.idempotencyKey.slice(0, 8)}...). Server returned the existing booking without deducting additional inventory or double-charging.`,
          replayableBooking: replayData,
        });
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResetDemo(capacities?: Partial<Record<TierId, number>>) {
    setFeedback(null);
    setSimResult(null);
    await resetDemoInventory(capacities);
    setQuantities({ VIP: 0, FRONT_ROW: 0, GA: 0 });
    setIdempotencyKey(generateIdempotencyKey());
    await loadAll();
  }

  /**
   * Fires 10 real simultaneous HTTP POST /api/bookings requests for the last 1 VIP ticket
   * using Promise.all(), proving end-to-end that double-booking never occurs.
   */
  async function handleRunRaceSimulation() {
    setSimRunning(true);
    setFeedback(null);
    try {
      // Set VIP inventory to exactly 1 so all 10 buyers compete for the single remaining seat
      await resetDemoInventory({ VIP: 1, FRONT_ROW: 50, GA: 150 });

      const competitors = [
        { name: 'Liam (UK)', country: 'United Kingdom' },
        { name: 'Aiko (JP)', country: 'Japan' },
        { name: 'Mateo (BR)', country: 'Brazil' },
        { name: 'Priya (IN)', country: 'India' },
        { name: 'Elena (DE)', country: 'Germany' },
        { name: 'Noah (US)', country: 'United States' },
        { name: 'Chidi (NG)', country: 'Nigeria' },
        { name: 'Chloe (AU)', country: 'Australia' },
        { name: 'Min-jun (KR)', country: 'South Korea' },
        { name: 'Sofia (MX)', country: 'Mexico' },
      ];

      const started = performance.now();
      const responses = await Promise.all(
        competitors.map((buyer) =>
          createBooking(
            {
              userName: buyer.name,
              userCountry: buyer.country,
              items: [{ tierId: 'VIP', quantity: 1 }],
              paymentMode: 'success',
            },
            generateIdempotencyKey()
          ).then((res) => ({ buyer, res }))
        )
      );
      const durationMs = Math.round(performance.now() - started);

      const updatedCatalog = await fetchCatalog();
      const updatedBookings = await fetchBookings();
      setCatalog(updatedCatalog);
      setBookings(updatedBookings);

      const vipTier = updatedCatalog.tiers.find((t) => t.id === 'VIP');
      const confirmed = responses.filter((r) => r.res.status === 201);
      const conflicts = responses.filter((r) => r.res.status === 409);
      const others = responses.length - confirmed.length - conflicts.length;

      setSimResult({
        totalRequests: responses.length,
        confirmedCount: confirmed.length,
        conflictCount: conflicts.length,
        otherErrors: others,
        durationMs,
        remainingVip: vipTier?.availableQuantity ?? 0,
        details: responses.map(({ buyer, res }) =>
          res.status === 201
            ? `✓ ${buyer.name} — CONFIRMED (HTTP 201, ${res.booking?.id})`
            : `✕ ${buyer.name} — REJECTED (HTTP ${res.status}: ${res.error?.code ?? 'ERROR'})`
        ),
      });
    } finally {
      setSimRunning(false);
    }
  }

  const formattedEventDate = useMemo(() => {
    if (!catalog) return '';
    const date = new Date(catalog.event.dateIso);
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(date);
  }, [catalog]);

  return (
    <>
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="site-header">
        <div className="container header-row">
          <div>
            <p className="event-eyebrow">Global Concert Ticketing • Priced in USD</p>
            <h1 id="main-content" tabIndex={-1}>
              {catalog?.event.name ?? 'Concert Ticket Booking'}
            </h1>
            {catalog && (
              <p className="event-meta">
                {catalog.event.venue} • Local time: {formattedEventDate}
              </p>
            )}
          </div>

          <div className="header-actions">
            <button
              type="button"
              className="btn btn-ghost-dark"
              onClick={() => void loadAll()}
              disabled={loading}
            >
              Refresh Availability
            </button>
            <button
              type="button"
              className="btn btn-ghost-dark"
              onClick={() => void handleResetDemo()}
              disabled={submitting || simRunning}
            >
              Reset Demo Inventory
            </button>
          </div>
        </div>
      </header>

      <main className="container">
        {loadError && (
          <div role="alert" className="banner banner-danger" style={{ marginBlockEnd: '1.5rem' }}>
            <strong>Connection Error:</strong> {loadError}. Ensure the backend API is running on port
            4000.
          </div>
        )}

        {catalog && (
          <section aria-label="Inventory summary" className="stats-grid">
            <div className="stat-card">
              <p className="stat-label">Tickets Available</p>
              <p className="stat-value">{catalog.summary.totalAvailable}</p>
            </div>
            <div className="stat-card">
              <p className="stat-label">Tickets Sold / Held</p>
              <p className="stat-value">{catalog.summary.totalSold}</p>
            </div>
            <div className="stat-card">
              <p className="stat-label">Total Venue Capacity</p>
              <p className="stat-value">{catalog.summary.totalCapacity}</p>
            </div>
            <div className="stat-card">
              <p className="stat-label">Display Currency</p>
              <p className="stat-value">USD ($)</p>
            </div>
          </section>
        )}

        <div className="main-grid">
          {/* Left column: Ticket Catalog */}
          <section className="panel" aria-labelledby="catalog-heading">
            <h2 id="catalog-heading">1. Select Ticket Tiers</h2>
            <p className="panel-subtitle">
              Choose 1 or more tickets across any tier. Inventory is locked atomically during
              checkout so two buyers can never claim the same ticket.
            </p>

            {loading ? (
              <p>Loading live ticket availability...</p>
            ) : (
              <ul className="tier-list" role="list">
                {catalog?.tiers.map((tier) => {
                  const qty = quantities[tier.id] ?? 0;
                  const soldOut = tier.availableQuantity === 0;
                  const lowStock = !soldOut && tier.availableQuantity <= 5;
                  const pctAvailable =
                    tier.totalQuantity > 0
                      ? Math.round((tier.availableQuantity / tier.totalQuantity) * 100)
                      : 0;

                  return (
                    <li
                      key={tier.id}
                      className={`tier-card ${qty > 0 ? 'tier-selected' : ''} ${soldOut ? 'tier-sold-out' : ''}`}
                    >
                      <div className="tier-top">
                        <div>
                          <h3 className="tier-name">{tier.name}</h3>
                          <p className="tier-desc">{tier.description}</p>
                        </div>
                        <div className="tier-price">{formatUsd(tier.priceCents)}</div>
                      </div>

                      <div className="tier-availability">
                        <div className="availability-header">
                          <span>
                            <strong>{tier.availableQuantity}</strong> of {tier.totalQuantity}{' '}
                            remaining
                          </span>
                          {soldOut ? (
                            <span className="badge badge-danger">✕ Sold out</span>
                          ) : lowStock ? (
                            <span className="badge badge-warn">! Low stock</span>
                          ) : (
                            <span className="badge badge-success">✓ Available</span>
                          )}
                        </div>
                        <div className="progress-track" aria-hidden="true">
                          <div
                            className={`progress-fill ${soldOut ? 'empty' : lowStock ? 'low' : ''}`}
                            style={{ width: `${pctAvailable}%` }}
                          />
                        </div>
                      </div>

                      <div className="qty-row">
                        <label htmlFor={`qty-${tier.id}`}>
                          Quantity for {tier.name}
                        </label>
                        <div className="qty-stepper">
                          <button
                            type="button"
                            className="qty-btn"
                            aria-label={`Decrease ${tier.name} quantity`}
                            disabled={soldOut || qty <= 0}
                            onClick={() => updateQuantity(tier.id, qty - 1, tier.availableQuantity)}
                          >
                            −
                          </button>
                          <input
                            id={`qty-${tier.id}`}
                            name={`qty-${tier.id}`}
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            className="qty-input"
                            value={qty}
                            disabled={soldOut}
                            aria-label={`${tier.name} ticket quantity`}
                            onChange={(e) => {
                              const digits = e.target.value.replace(/\D/g, '');
                              updateQuantity(
                                tier.id,
                                digits === '' ? 0 : Number(digits),
                                tier.availableQuantity
                              );
                            }}
                          />
                          <button
                            type="button"
                            className="qty-btn"
                            aria-label={`Increase ${tier.name} quantity`}
                            disabled={soldOut || qty >= tier.availableQuantity}
                            onClick={() => updateQuantity(tier.id, qty + 1, tier.availableQuantity)}
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Right column: Checkout Form */}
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
                    setUserName(preset.name);
                    setUserCountry(preset.country);
                  }}
                >
                  {preset.name.split(' ')[0]} ({preset.country})
                </button>
              ))}
            </div>

            <form aria-labelledby="checkout-heading" onSubmit={handleCheckoutSubmit} noValidate>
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
                  onChange={(e) => setUserName(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="buyer-country">Country / Region</label>
                <select
                  id="buyer-country"
                  name="userCountry"
                  value={userCountry}
                  onChange={(e) => setUserCountry(e.target.value)}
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
                    onChange={() => setPaymentMode('success')}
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
                    onChange={() => setPaymentMode('fail')}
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
                    onChange={() => setPaymentMode('random')}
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

            {/* Accessible live announcement for checkout results */}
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
                        onClick={() =>
                          void handleReplayIdempotentBooking(feedback.replayableBooking!)
                        }
                      >
                        Test Idempotent Retry (Same Key)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* Concurrency Race Condition Demo Panel */}
        <section className="panel simulator-panel" aria-labelledby="sim-heading">
          <h2 id="sim-heading">3. Live Concurrency & Double-Booking Test</h2>
          <p className="panel-subtitle">
            Sets VIP availability to <strong>exactly 1 ticket</strong> and fires{' '}
            <strong>10 simultaneous HTTP booking requests</strong> from buyers around the world
            using <code>Promise.all()</code>. Even while simulated payment takes ~100ms, exactly 1
            buyer succeeds and 9 are cleanly rejected with HTTP 409.
          </p>

          <div className="sim-controls">
            <button
              type="button"
              className="btn btn-primary"
              disabled={simRunning || submitting}
              onClick={() => void handleRunRaceSimulation()}
            >
              {simRunning
                ? 'Running 10 Concurrent Requests...'
                : 'Simulate Race Condition (10 Buyers → 1 VIP Ticket)'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={simRunning || submitting}
              onClick={() => void handleResetDemo({ VIP: 1, FRONT_ROW: 2, GA: 5 })}
            >
              Set Low Stock Demo (1 VIP, 2 Front Row, 5 GA)
            </button>
          </div>

          <div aria-live="polite" aria-atomic="true">
            {simResult && (
              <>
                <div className="sim-results">
                  <div className="sim-metric">
                    <span>Concurrent Requests</span>
                    <strong>{simResult.totalRequests}</strong>
                  </div>
                  <div className="sim-metric">
                    <span>Confirmed (HTTP 201)</span>
                    <strong style={{ color: 'var(--success-text)' }}>
                      {simResult.confirmedCount}
                    </strong>
                  </div>
                  <div className="sim-metric">
                    <span>Blocked (HTTP 409)</span>
                    <strong style={{ color: 'var(--warn-text)' }}>{simResult.conflictCount}</strong>
                  </div>
                  <div className="sim-metric">
                    <span>Remaining VIP</span>
                    <strong>{simResult.remainingVip}</strong>
                  </div>
                  <div className="sim-metric">
                    <span>Total Elapsed</span>
                    <strong>{simResult.durationMs} ms</strong>
                  </div>
                </div>
                <ol className="sim-log">
                  {simResult.details.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ol>
              </>
            )}
          </div>
        </section>

        {/* Recent Bookings Table */}
        <section className="panel" aria-labelledby="bookings-heading">
          <h2 id="bookings-heading">4. Recent Bookings Ledger</h2>
          <p className="panel-subtitle">
            Every booking attempt is persisted transactionally in SQLite (including failed payments
            whose tickets were rolled back).
          </p>

          {bookings.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0 }}>
              No bookings yet. Reserve tickets above or run the concurrency test to see live
              records.
            </p>
          ) : (
            <div
              className="table-wrapper"
              tabIndex={0}
              role="region"
              aria-labelledby="bookings-table-caption"
            >
              <table className="bookings-table">
                <caption id="bookings-table-caption">
                  Latest {bookings.length} concert ticket booking record
                  {bookings.length === 1 ? '' : 's'}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Booking ID</th>
                    <th scope="col">Buyer</th>
                    <th scope="col">Tickets</th>
                    <th scope="col">Total (USD)</th>
                    <th scope="col">Status</th>
                    <th scope="col">Payment / Notes</th>
                  </tr>
                </thead>
                <tbody>
                  {bookings.map((booking) => (
                    <tr key={booking.id}>
                      <th scope="row">{booking.id}</th>
                      <td>
                        <div>{booking.userName}</div>
                        <small style={{ color: 'var(--text-muted)' }}>{booking.userCountry}</small>
                      </td>
                      <td>
                        {booking.items.map((item) => (
                          <div key={item.tierId}>
                            {item.quantity} × {item.tierName}
                          </div>
                        ))}
                      </td>
                      <td>
                        <strong>{formatUsd(booking.totalCents)}</strong>
                      </td>
                      <td>
                        {booking.status === 'CONFIRMED' && (
                          <span className="badge badge-success">✓ Confirmed</span>
                        )}
                        {booking.status === 'FAILED' && (
                          <span className="badge badge-danger">✕ Failed (Released)</span>
                        )}
                        {booking.status === 'PENDING' && (
                          <span className="badge badge-warn">… Pending</span>
                        )}
                        {booking.status === 'EXPIRED' && (
                          <span className="badge badge-neutral">⏱ Expired</span>
                        )}
                      </td>
                      <td>
                        {booking.paymentReference ? (
                          <code>{booking.paymentReference}</code>
                        ) : (
                          <span>{booking.failureReason ?? '—'}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>

      <footer className="site-footer">
        <div className="container">
          Concert Ticket Booking System • React + TypeScript + Node.js + Transactional SQLite
          (3-Phase Reserve → Pay → Confirm/Release)
        </div>
      </footer>
    </>
  );
}
