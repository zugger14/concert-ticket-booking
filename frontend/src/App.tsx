import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  createBooking,
  fetchBookings,
  fetchCatalog,
  formatUsd,
  generateIdempotencyKey,
  getCatalogStreamUrl,
  resetDemoInventory,
} from './api';
import { BookingsTable } from './components/BookingsTable';
import {
  CheckoutForm,
  type FeedbackMessage,
  type ReplayableBooking,
} from './components/CheckoutForm';
import { Header } from './components/Header';
import { RaceSimulator, type RaceSimulationSummary } from './components/RaceSimulator';
import { StatsBar } from './components/StatsBar';
import { TierCatalog } from './components/TierCatalog';
import type {
  Booking,
  CatalogResponse,
  PaymentSimulationMode,
  TierId,
} from './types';

export function App() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [liveConnected, setLiveConnected] = useState(false);

  const [quantities, setQuantities] = useState<Record<TierId, number>>({
    VIP: 0,
    FRONT_ROW: 0,
    GA: 0,
  });

  const [userName, setUserName] = useState('Maya Lin');
  const [userCountry, setUserCountry] = useState('United States');
  const [paymentMode, setPaymentMode] = useState<PaymentSimulationMode>('success');

  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => generateIdempotencyKey());
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackMessage | null>(null);

  const [simRunning, setSimRunning] = useState(false);
  const [simResult, setSimResult] = useState<RaceSimulationSummary | null>(null);

  const nameInputRef = useRef<HTMLInputElement>(null);

  const applyCatalogSnapshot = useCallback((nextCatalog: CatalogResponse) => {
    setCatalog(nextCatalog);
    // Clamp any selected cart quantities if another buyer reduced live availability
    setQuantities((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const tier of nextCatalog.tiers) {
        if ((next[tier.id] ?? 0) > tier.availableQuantity) {
          next[tier.id] = tier.availableQuantity;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const loadAll = useCallback(async () => {
    try {
      setLoadError(null);
      const [cat, recent] = await Promise.all([fetchCatalog(), fetchBookings()]);
      applyCatalogSnapshot(cat);
      setBookings(recent);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach booking server');
    } finally {
      setLoading(false);
    }
  }, [applyCatalogSnapshot]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Subscribe to Server-Sent Events (/api/tickets/stream) for real-time multi-tab sync
  useEffect(() => {
    if (typeof EventSource === 'undefined') {
      return;
    }

    const source = new EventSource(getCatalogStreamUrl());

    const handleCatalogEvent = (event: MessageEvent<string>) => {
      try {
        const snapshot = JSON.parse(event.data) as CatalogResponse;
        applyCatalogSnapshot(snapshot);
        setLiveConnected(true);
        // Keep recent bookings ledger in sync when another tab books or resets
        void fetchBookings().then(setBookings).catch(() => {});
      } catch {
        // Ignore malformed SSE payload
      }
    };

    source.addEventListener('catalog', handleCatalogEvent as EventListener);
    source.onopen = () => setLiveConnected(true);
    source.onerror = () => setLiveConnected(false);

    return () => {
      source.removeEventListener('catalog', handleCatalogEvent as EventListener);
      source.close();
    };
  }, [applyCatalogSnapshot]);

  const selectedItems = useMemo(() => {
    if (!catalog) return [];
    return catalog.tiers
      .map((tier) => ({ tier, quantity: quantities[tier.id] ?? 0 }))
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
    const clamped = Math.max(
      0,
      Math.min(maxAvailable, Math.floor(Number.isNaN(nextValue) ? 0 : nextValue))
    );
    setQuantities((prev) => ({ ...prev, [tierId]: clamped }));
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
          replayableBooking: { idempotencyKey: attemptKey, ...payload },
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

  async function handleReplayIdempotentBooking(replayData: ReplayableBooking) {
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

  async function handleRunRaceSimulation() {
    setSimRunning(true);
    setFeedback(null);
    try {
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

      const [updatedCatalog, updatedBookings] = await Promise.all([
        fetchCatalog(),
        fetchBookings(),
      ]);
      applyCatalogSnapshot(updatedCatalog);
      setBookings(updatedBookings);

      const vipTier = updatedCatalog.tiers.find((t) => t.id === 'VIP');
      const confirmed = responses.filter((r) => r.res.status === 201);
      const conflicts = responses.filter((r) => r.res.status === 409);

      setSimResult({
        totalRequests: responses.length,
        confirmedCount: confirmed.length,
        conflictCount: conflicts.length,
        otherErrors: responses.length - confirmed.length - conflicts.length,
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
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date(catalog.event.dateIso));
  }, [catalog]);

  return (
    <>
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <Header
        catalog={catalog}
        formattedEventDate={formattedEventDate}
        liveConnected={liveConnected}
        loading={loading}
        busy={submitting || simRunning}
        onRefresh={() => void loadAll()}
        onReset={() => void handleResetDemo()}
      />

      <main className="container">
        {loadError && (
          <div role="alert" className="banner banner-danger" style={{ marginBlockEnd: '1.5rem' }}>
            <strong>Connection Error:</strong> {loadError}. Ensure the backend API is running on
            port 4000.
          </div>
        )}

        {catalog && <StatsBar summary={catalog.summary} />}

        <div className="main-grid">
          <TierCatalog
            tiers={catalog?.tiers ?? []}
            quantities={quantities}
            loading={loading}
            onUpdateQuantity={updateQuantity}
          />

          <CheckoutForm
            nameInputRef={nameInputRef}
            userName={userName}
            userCountry={userCountry}
            paymentMode={paymentMode}
            selectedItems={selectedItems}
            totalSelectedCount={totalSelectedCount}
            totalCents={totalCents}
            idempotencyKey={idempotencyKey}
            submitting={submitting}
            loading={loading}
            feedback={feedback}
            onChangeUserName={setUserName}
            onChangeUserCountry={setUserCountry}
            onChangePaymentMode={setPaymentMode}
            onSubmit={handleCheckoutSubmit}
            onReplayIdempotent={(data) => void handleReplayIdempotentBooking(data)}
          />
        </div>

        <RaceSimulator
          simRunning={simRunning}
          disabled={simRunning || submitting}
          simResult={simResult}
          onRunSimulation={() => void handleRunRaceSimulation()}
          onSetLowStock={() => void handleResetDemo({ VIP: 1, FRONT_ROW: 2, GA: 5 })}
        />

        <BookingsTable bookings={bookings} />
      </main>

      <footer className="site-footer">
        <div className="container">
          Concert Ticket Booking System • React + TypeScript + Node.js + Transactional SQLite /
          PostgreSQL (3-Phase Reserve → Pay → Confirm/Release + Live SSE)
        </div>
      </footer>
    </>
  );
}
