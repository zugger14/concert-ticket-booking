# Concert Ticket Booking System

An end-to-end concert ticket booking application built with **React + TypeScript** (frontend) and **Node.js + TypeScript + Express + SQLite** (backend), designed to guarantee **zero double-booking under race conditions**, support **global buyers (priced in USD)**, and scale cleanly toward **1M DAU / 50k concurrent users / 99.99% availability / p95 < 500ms**.

---

## Features

- **Ticket Catalog & Tiers (USD)**
  - **VIP** — `$100`
  - **Front Row** — `$50`
  - **General Admission (GA)** — `$10`
- **Live Availability View**: Real-time remaining quantity per tier, venue totals, and clear stock indicators.
- **Atomic Multi-Tier Booking**: Book 1+ tickets across one or multiple tiers in a single all-or-nothing transaction.
- **No Double-Booking Under Concurrency**: 3-phase **Atomic Reserve → Async Payment → Confirm / Release** flow backed by ACID transactions, guarded conditional SQL updates, database `CHECK` constraints, canonical lock ordering, and `Idempotency-Key` enforcement.
- **Simulated Payments**: Toggle between **Always Succeed**, **Always Fail** (proves automatic inventory rollback), or **Random**.
- **Global Buyers**: Supports buyers from any country, renders event time in the viewer's local timezone, and displays all prices in USD.
- **Built-in Live Race-Condition Simulator**: One-click button in the UI fires 10 simultaneous HTTP booking requests for the last remaining VIP ticket to prove zero double-booking live.

---

## Quick Start

### Prerequisites
- **Node.js >= 22.5.0** (uses Node's built-in transactional `node:sqlite` driver — zero Docker or external DB setup required!)
- **npm >= 9**

### 1. Install dependencies
```bash
npm install
```

### 2. Run both Backend API and React Frontend
```bash
npm run dev
```
- **Frontend UI**: http://localhost:5173
- **Backend API**: http://localhost:4000

### 3. Run automated tests (including concurrency & race-condition tests)
```bash
npm test
```

### 4. Typecheck & Production Build
```bash
npm run typecheck
npm run build
```

---

## Project Structure

```text
concert-ticket-booking/
├── backend/
│   └── src/
│       ├── index.ts            # Server entry point, graceful shutdown, expired-hold reaper
│       ├── app.ts              # Express REST API routes & centralized error handling
│       ├── bookingService.ts   # 3-phase concurrency-safe booking logic (Reserve -> Pay -> Confirm/Release)
│       ├── db.ts               # SQLite WAL setup, schema constraints, BEGIN IMMEDIATE helper
│       ├── payment.ts          # Simulated async payment gateway (success / fail / random)
│       ├── validation.ts       # Zod input validation + canonical tier sorting (deadlock prevention)
│       ├── types.ts            # Domain models & typed HTTP errors
│       └── booking.test.ts     # 10 integration & high-concurrency race-condition tests
├── frontend/
│   └── src/
│       ├── App.tsx             # Catalog, global checkout form, live race simulator, bookings ledger
│       ├── api.ts              # Typed HTTP client with Idempotency-Key header support
│       ├── types.ts            # Shared frontend API types
│       └── styles.css          # Accessible responsive styling (container queries, high-contrast focus)
└── README.md                   # Setup, concurrency explanation, trade-offs, and scaling architecture
```

---

## REST API Reference

| Method & Path | Description | Key Status Codes |
| :--- | :--- | :--- |
| `GET /api/health` | Health & readiness check | `200 OK` |
| `GET /api/tickets` | Fetch event details & live tier availability (USD) | `200 OK` |
| `POST /api/bookings` | Book 1+ tickets across 1+ tiers (supports `Idempotency-Key` header) | `201 Created`, `200 OK` (idempotent replay), `400`, `402 Payment Failed`, `409 Conflict`, `422 Payload Mismatch` |
| `GET /api/bookings` | List recent bookings | `200 OK` |
| `GET /api/bookings/:id` | Fetch a single booking receipt | `200 OK`, `404 Not Found` |
| `POST /api/demo/reset` | Reset inventory for testing/demos (accepts optional custom capacities) | `200 OK` |

### Example `curl` Booking Request
```bash
curl -X POST http://localhost:4000/api/bookings \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 11111111-2222-3333-4444-555555555555" \
  -d '{
    "userName": "Aiko Tanaka",
    "userCountry": "Japan",
    "items": [
      { "tierId": "VIP", "quantity": 1 },
      { "tierId": "GA", "quantity": 2 }
    ],
    "paymentMode": "success"
  }'
```

---

## Consistency & Concurrency: How Double-Booking Is Prevented

### Why a Naive Implementation Fails
A common mistake in ticket booking systems is **check-then-act around an async payment call**:

```text
Request A: SELECT available_quantity (sees 1) ──► await chargePayment() (150ms) ──► UPDATE qty = qty - 1
Request B:             SELECT available_quantity (ALSO sees 1!) ──► await chargePayment() ──► UPDATE qty = qty - 1
Result: BOTH succeed -> DOUBLE BOOKING! (available_quantity becomes -1)
```

### Our Solution: 3-Phase Atomic Reserve → Async Pay → Confirm / Release

```mermaid
sequenceDiagram
    participant Client
    participant API as Node.js API
    participant DB as Transactional DB
    participant Pay as Payment Gateway

    Client->>API: POST /api/bookings (Idempotency-Key)
    rect rgb(235, 248, 255)
        Note over API,DB: Phase 1 — Short Atomic Reservation (< 5ms)
        API->>DB: BEGIN IMMEDIATE
        API->>DB: Release expired PENDING holds
        API->>DB: Check Idempotency-Key (replay / block in-flight / reject mismatch)
        API->>DB: UPDATE ticket_tiers SET available_quantity = available_quantity - qty<br/>WHERE id = ? AND available_quantity >= ? (canonical tier order)
        API->>DB: INSERT bookings (status = 'PENDING', expires_at = now + 5m)
        API->>DB: COMMIT (lock released!)
    end

    Note over API,Pay: Phase 2 — Async Payment (NO DB lock held)
    API->>Pay: charge(amountCents, USD)

    rect rgb(236, 253, 245)
        Note over API,DB: Phase 3 — Atomic Confirm or Compensate (< 5ms)
        alt Payment Succeeded
            API->>DB: BEGIN IMMEDIATE → UPDATE bookings SET status = 'CONFIRMED' → COMMIT
            API-->>Client: 201 Created (Confirmed Receipt)
        else Payment Failed / Error
            API->>DB: BEGIN IMMEDIATE → UPDATE bookings SET status = 'FAILED'<br/>AND restore available_quantity = available_quantity + qty → COMMIT
            API-->>Client: 402 Payment Required (Tickets Released)
        end
    end
```

### Five Layers of Protection Working Together

1. **Short-Lived `BEGIN IMMEDIATE` Write Transaction**: Acquires the write lock upfront at Phase 1 start so two concurrent writers never read stale `available_quantity` and never hit read-to-write lock-upgrade deadlocks.
2. **Atomic Conditional `UPDATE` (`WHERE available_quantity >= ?`)**: Check and decrement happen in a **single atomic SQL statement**. If `changes === 0`, the transaction throws `InsufficientInventoryError` and rolls back all earlier tiers in a multi-tier order (all-or-nothing).
3. **Database-Level Invariants (`CHECK` & `UNIQUE`)**:
   - `CHECK (available_quantity >= 0 AND available_quantity <= total_quantity)` makes negative inventory impossible even if application code had a bug.
   - `UNIQUE (idempotency_key)` enforces retry safety at the database layer.
4. **No DB Locks Held During External I/O + Hold Expiration Reaper**:
   - Payment runs in Phase 2 *outside* any database transaction so slow payment gateways never block other buyers.
   - If the server crashes between Phase 1 and Phase 3, `expires_at` ensures abandoned `PENDING` holds are automatically reclaimed and returned to available stock.
5. **Idempotency-Key + Payload Fingerprint + Canonical Lock Ordering**:
   - Re-sending the same `Idempotency-Key` returns the original booking instead of double-booking or double-charging.
   - Reusing the same key with a different payload returns `422 Unprocessable Entity`.
   - Multi-tier items are sorted deterministically (`FRONT_ROW` → `GA` → `VIP`) before updating rows so concurrent multi-tier bookings cannot deadlock in PostgreSQL (`SELECT ... FOR UPDATE`).

### Exact PostgreSQL Production Equivalent
Moving from local SQLite to production PostgreSQL requires **zero architectural changes** — only swapping the driver (`pg` pool) and keeping the exact same atomic SQL:

```sql
BEGIN;
-- Atomic conditional update acquires row-level lock on the tier row and checks stock in one statement
UPDATE ticket_tiers
SET available_quantity = available_quantity - $1, updated_at = NOW()
WHERE id = $2 AND available_quantity >= $1
RETURNING id, name, price_cents, available_quantity;
-- If 0 rows returned -> ROLLBACK and return 409 Conflict
INSERT INTO bookings (...) VALUES (..., 'PENDING', NOW() + INTERVAL '5 minutes');
COMMIT;
```

---

## Summary of Trade-offs & Decisions

| Decision | Chosen Approach | Alternative Considered | Why We Chose It (Trade-off) |
| :--- | :--- | :--- | :--- |
| **Local Data Store** | SQLite via Node's built-in `node:sqlite` (`WAL` + `BEGIN IMMEDIATE`) | Requiring Docker + PostgreSQL locally, or plain in-memory JS Map | Gives **real relational SQL, ACID transactions, `CHECK`/`UNIQUE` constraints**, and zero-setup startup (`npm install && npm run dev`). Trade-off: single-writer file DB isn't for horizontal production scale — replaced by PostgreSQL in production (documented below). |
| **Locking Strategy** | 3-Phase Reserve (`PENDING`) → Async Pay → Confirm/Release | Holding a DB transaction open during payment, or in-memory JS mutex | Holding DB locks during payment destroys throughput and exhausts connection pools; an in-memory JS mutex breaks as soon as you run >1 Node server. Trade-off: adds a small `PENDING` state and expiration reaper, which is standard in real ticketing systems. |
| **Inventory Model** | Counter-based tier inventory (`available_quantity`) | Individual seat rows (`seat_1` .. `seat_10000`) | The assignment specifies tier quantities (VIP, Front Row, GA) rather than a seat map. Counter updates are simpler and faster. Trade-off: at extreme flash-sale concurrency (50k users hitting 1 row), we bucket/shard counters (e.g., 16 sub-buckets per tier) in production. |
| **Money Representation** | Integer cents (`priceCents`, `totalCents`) | JavaScript floating-point dollars | Eliminates floating-point rounding bugs (`0.1 + 0.2 !== 0.3`). |
| **Retry Safety** | `Idempotency-Key` header + SHA-256 request hash | Relying only on disabling the frontend button | Network timeouts and mobile retries happen after the button is clicked. Server-side idempotency protects against duplicate bookings and double charges. |
| **Validation & UX** | Zod on backend + accessible native HTML forms & live regions on frontend | Unvalidated JSON + minimal HTML | Server-side validation enforces security/integrity; client-side UX gives instant clear feedback and live race-condition verification. |

---

## Scaling Architecture (Non-Functional Requirements)

> Per assignment guidelines, the local app runs as a single Node + SQLite instance; below is the production architecture designed to meet the stated targets.

### High-Level Production Architecture

```mermaid
flowchart LR
    Users["Global Users (1M DAU / 50k Peak)"] --> Edge["Global Anycast CDN + WAF + Edge Rate Limiter / Waiting Room"]
    Edge -->|Static React SPA| CDN["Edge Asset Cache"]
    Edge -->|GET /api/tickets| ReadRegion["Regional API Clusters (Multi-Region)"]
    ReadRegion --> RedisRead["Regional Redis Cache (1-2s TTL)"]
    RedisRead -->|Cache Miss| PGReplica["Regional Postgres Read Replicas"]

    Edge -->|POST /api/bookings<br/>Private Backbone| HomeRegion["Event Home Region (Active-Active Multi-AZ)"]
    HomeRegion --> PgBouncer["PgBouncer Connection Pool"]
    PgBouncer --> PGPrimary["PostgreSQL Primary (Sync Standby in AZ-2/AZ-3)"]
    HomeRegion --> Pay["Payment Provider (Stripe/Adyen) + Circuit Breaker"]
    HomeRegion --> Queue["Kafka / SQS (Async Emails, Receipts, Analytics)"]
    Reaper["Hold-Expiration Worker"] --> PGPrimary
```

### 1. Availability Target: Four Nines (`99.99%` ≤ 52.6 min downtime/year)
- **Eliminate Single Points of Failure (Multi-AZ Active-Active)**:
  - Stateless Node.js API containers run across **≥ 3 Availability Zones** behind a regional load balancer with automated readiness checks (`/api/health`) and graceful shutdown (`SIGTERM`).
  - **PostgreSQL HA**: Primary instance with a **synchronous standby** in a second AZ (zero data loss, `RPO = 0`, automated failover `< 30s`) plus an asynchronous replica in a third AZ and continuous WAL archiving to durable object storage.
- **Multi-Region Failover**:
  - Global Load Balancer / Anycast DNS monitors regional health and automatically fails traffic over to a warm secondary region if an entire region degrades.
- **Resilience & Blast-Radius Control**:
  - Circuit breakers & timeouts around payment providers so an external payment outage degrades cleanly rather than stalling worker threads.
  - Zero-downtime rolling / blue-green deployments with backward-compatible expand-contract DB migrations.
  - Synthetic canary bookings + SLO burn-rate alerts on `5xx` error rate and p95 latency.

### 2. Scale Target: `1,000,000 DAU` & Peak `50,000 Concurrent Users`
Ticketing traffic is **extremely read-heavy and bursty** (e.g., 95%+ reads during a concert drop, followed by sudden write spikes):
- **Absorbing Read Traffic (95%+ of 50k concurrent users)**:
  - Frontend assets served from global CDN edge.
  - `GET /api/tickets` served from **regional Redis caches** (short 1–2s TTL or updated asynchronously via CDC/pub-sub) with **PostgreSQL Read Replicas** behind them. 50,000 concurrent browsers never touch the primary write database.
- **Handling Write Spikes Without Collapsing the Database**:
  - **Edge Queue / Virtual Waiting Room**: For viral on-sales, admit buyers to the checkout endpoint at a controlled token-bucket rate so downstream DB throughput stays in its optimal sweet spot.
  - **Connection Pooling (`PgBouncer` in transaction mode)**: Multiplexes tens of thousands of client connections onto ~100–200 active Postgres connections.
  - **Eliminating Hot-Row Contention (Counter Sharding)**: Under 50k concurrent writes for `GA`, updating a single `ticket_tiers` row serializes all writes on one row lock. At scale, split `GA` inventory into **N buckets** (e.g., 16 rows: `GA_0`..`GA_15`, each holding 1/16th of tickets). Checkout picks a random bucket (`WHERE available_quantity >= qty`) and falls back to another bucket if empty — multiplying write throughput by **16×** while keeping strict ACID safety!
  - **Async Non-Critical Side Effects**: Confirmation emails, QR ticket PDFs, and analytics are emitted via a **Transactional Outbox → Kafka/SQS** so checkout never waits on downstream services.

### 3. Performance Target: Booking Request `p95 < 500ms`
| Step | Target Latency (p95) | How We Keep It Fast |
| :--- | :--- | :--- |
| Global Edge TLS + Routing over Cloud Backbone | `40 – 80 ms` | Terminate TLS at nearest Edge PoP; route to home region over persistent HTTP/2 keep-alive connections |
| API Validation + `Idempotency-Key` Lookup | `5 – 15 ms` | Fast in-process validation + indexed `UNIQUE` key lookup (or Redis pre-check) |
| Phase 1 Atomic Inventory Reserve (Postgres) | `10 – 25 ms` | Single indexed `UPDATE ... WHERE available_quantity >= $1 RETURNING *` on sharded tier bucket; no full scans; no long locks |
| Payment Processing | `150 – 280 ms` *(or decoupled)* | **Key production pattern**: Split checkout into **Two-Step Reserve & Pay**: `POST /api/holds` reserves tickets in **`< 120ms p95`**, then the browser pays Stripe/Adyen directly and an async webhook confirms the booking. Even with synchronous payment capture, total p95 stays `< 450ms`. |
| Phase 3 Confirm Update + Response | `10 – 20 ms` | Single primary-key `UPDATE` + outbox insert |
| **Total Booking Request p95** | **`< 150 ms` (2-step) / `< 420 ms` (sync)** | Comfortably under the **500 ms** p95 SLA |

### 4. Supporting Global Users (Consistency vs. Latency)
- **Single-Leader Home Region per Event**: Concerts have a single physical venue and bounded inventory. Rather than running slow cross-region distributed two-phase commits (which hurt both latency and availability), each event is owned by a single **Home Region** database cluster (partitioned by `event_id`).
- Global users get **fast local reads** (CDN + regional Redis replicas) and **strongly consistent writes** routed over private cloud backbone (e.g., AWS Global Accelerator / Google Cloud Global LB) to the event's home region.
- All prices are stored as integer **USD cents** (`currency: 'USD'`) and event timestamps are stored in **UTC ISO-8601**, formatted into each buyer's local timezone in the browser.
