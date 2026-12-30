# Concert Ticket Booking System

[![CI](https://github.com/zugger14/concert-ticket-booking/actions/workflows/ci.yml/badge.svg)](https://github.com/zugger14/concert-ticket-booking/actions/workflows/ci.yml)

An end-to-end concert ticket booking application built with **React + TypeScript** (frontend) and **Node.js + TypeScript + Express** (backend) with pluggable **SQLite (zero-setup default)** and **PostgreSQL (Docker / production)** transactional stores.

Designed to guarantee **zero double-booking under race conditions**, sync live availability across tabs in real time, support **global buyers (priced in USD)**, and scale cleanly toward **1M DAU / 50k concurrent users / 99.99% availability / p95 < 500ms**.

---

## Features

- **Ticket Catalog & Tiers (USD)**
  - **VIP** — `$100`
  - **Front Row** — `$50`
  - **General Admission (GA)** — `$10`
- **Real-Time Availability Sync (SSE)**: Live remaining quantity per tier pushed instantaneously to all open browser tabs via Server-Sent Events (`GET /api/tickets/stream`), automatically clamping cart quantities if stock drops.
- **Atomic Multi-Tier Booking**: Book 1+ tickets across one or multiple tiers in a single all-or-nothing transaction.
- **No Double-Booking Under Concurrency**: 3-phase **Atomic Reserve → Async Payment → Confirm / Release** flow backed by ACID transactions, guarded conditional SQL updates, database `CHECK` constraints, canonical lock ordering, and `Idempotency-Key` enforcement.
- **Dual Transactional Store (`SQLite` + `PostgreSQL`)**: Runs out of the box locally with Node's built-in `node:sqlite`, or seamlessly switches to PostgreSQL (`pg` + `FOR UPDATE SKIP LOCKED`) when `DATABASE_URL` is configured (included in `docker-compose.yml`).
- **Simulated Payments**: Toggle between **Always Succeed**, **Always Fail** (proves automatic inventory rollback), or **Random**.
- **Observability**: Correlation IDs (`X-Request-Id`) on every request/response and structured JSON access latency logs.
- **Built-in Live Race-Condition Simulator + HTTP Load Test**: One-click UI button fires 10 simultaneous buyers for 1 VIP seat, plus `npm run load-test` benchmarks 200 concurrent HTTP requests with latency percentiles.

---

## Quick Start

### Option A: Zero-Setup Local Run (SQLite)
Requires **Node.js >= 22.5.0** and **npm >= 9**:

```bash
npm install
npm run dev
```

- **Frontend UI**: http://localhost:5173
- **Backend API**: http://localhost:4000

### Option B: Full Stack with PostgreSQL 16 (Docker Compose)
Works on any machine regardless of local Node.js version:

```bash
docker compose up --build
```

- **Frontend UI (Nginx + SSE proxy)**: http://localhost:5173
- **Backend API (connected to PostgreSQL 16)**: http://localhost:4000

### Tests, Concurrency Benchmark & Build
```bash
npm test            # Backend (11 tests) + Frontend (2 tests)
npm run load-test   # 200-request HTTP concurrency & p95 latency audit
npm run typecheck   # Strict TypeScript check across workspaces
npm run build       # Production builds for backend & frontend
```

---

## Measured Concurrency & Latency Benchmark (`npm run load-test`)

Fires **200 concurrent `POST /api/bookings` requests** across 50 parallel workers competing for **80 total tickets** (`10 VIP`, `20 Front Row`, `50 GA`) with simulated async payment latency:

```text
=== Concurrency & Correctness Audit ===
Total Requests:    200
Confirmed (201):   80 (expected 80)
Conflicts (409):   120 (expected 120)
Server Errors 5xx: 0
Remaining Stock:   0 (expected 0)
Oversold Count:    0

=== Latency Distribution ===
Wall-clock burst:  179.8 ms
Min:               0.2 ms
p50:               1.5 ms
p95:               100.0 ms  (target < 500 ms)
p99:               106.6 ms
Max:               114.2 ms

PASS: Zero double-bookings, zero 5xx errors, p95 < 500ms!
```

You can also benchmark a live Docker/PostgreSQL instance directly:
```bash
API_URL=http://localhost:4000 npm run load-test
```

---

## Project Structure

```text
concert-ticket-booking/
├── .github/workflows/ci.yml        # GitHub Actions CI: typecheck, tests, load-test, build
├── docker-compose.yml              # One-command PostgreSQL 16 + Backend + Nginx Frontend stack
├── Dockerfile.backend              # Multi-stage Node 22 backend container
├── Dockerfile.frontend             # Multi-stage Vite build + Nginx SSE-ready reverse proxy
├── nginx.conf                      # SPA + /api proxy config (proxy_buffering off for SSE)
├── backend/
│   └── src/
│       ├── index.ts                # Server startup, store selection, graceful shutdown, hold reaper
│       ├── app.ts                  # Express REST API + SSE live stream + error handling
│       ├── bookingService.ts       # 3-phase concurrency-safe booking orchestrator
│       ├── events.ts               # In-process pub/sub event bus for SSE live catalog sync
│       ├── payment.ts              # Simulated async payment gateway (success / fail / random)
│       ├── validation.ts           # Zod input validation + canonical tier sorting (deadlock prevention)
│       ├── types.ts                # Domain models & typed HTTP errors
│       ├── middleware/
│       │   └── observability.ts    # X-Request-Id tracing & structured JSON latency logs
│       ├── stores/
│       │   ├── types.ts            # BookingStore transactional interface & default tier seeds
│       │   ├── sqliteStore.ts      # Zero-config ACID SQLite store (WAL + BEGIN IMMEDIATE)
│       │   ├── postgresStore.ts    # Production PostgreSQL store (pg Pool + FOR UPDATE SKIP LOCKED)
│       │   └── createStore.ts      # Auto-selects PostgreSQL (DATABASE_URL) or SQLite
│       ├── scripts/
│       │   └── loadTest.ts         # 200-request HTTP concurrency & p95 latency benchmark
│       └── booking.test.ts         # 11 concurrency, rollback, idempotency, expiry & SSE tests
├── frontend/
│   └── src/
│       ├── App.tsx                 # State orchestration + EventSource (/api/tickets/stream) live sync
│       ├── api.ts                  # Typed HTTP client with Idempotency-Key support
│       ├── types.ts                # Shared frontend API types
│       ├── styles.css              # Accessible responsive CSS (container queries, high-contrast focus)
│       ├── App.test.tsx            # Vitest + React Testing Library UI tests
│       └── components/
│           ├── Header.tsx          # Concert metadata, live SSE indicator, refresh/reset controls
│           ├── StatsBar.tsx        # Real-time venue capacity & availability summary
│           ├── TierCatalog.tsx     # VIP / Front Row / GA cards & accessible quantity steppers
│           ├── CheckoutForm.tsx    # Mocked global buyer form, payment simulation, idempotent retry
│           ├── RaceSimulator.tsx   # Live 10-buyer concurrent HTTP race simulator
│           └── BookingsTable.tsx   # Responsive container-query bookings ledger
└── README.md                       # Setup, concurrency design, trade-offs, and scaling architecture
```

---

## REST API Reference

| Method & Path | Description | Key Status Codes |
| :--- | :--- | :--- |
| `GET /api/health` | Health, active storage engine (`sqlite`/`postgres`), and SSE subscriber count | `200 OK` |
| `GET /api/tickets` | Fetch event details & live tier availability (USD) | `200 OK` |
| `GET /api/tickets/stream` | Server-Sent Events (SSE) stream pushing live `catalog` snapshots | `200 OK` (`text/event-stream`) |
| `POST /api/bookings` | Book 1+ tickets across 1+ tiers (supports `Idempotency-Key` header) | `201 Created`, `200 OK` (replay), `400`, `402 Payment Failed`, `409 Conflict`, `422 Payload Mismatch` |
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
    participant DB as Transactional DB (SQLite / Postgres)
    participant Pay as Payment Gateway

    Client->>API: POST /api/bookings (Idempotency-Key)
    rect rgb(235, 248, 255)
        Note over API,DB: Phase 1 — Short Atomic Reservation (< 5ms)
        API->>DB: BEGIN (IMMEDIATE in SQLite / row locks in Postgres)
        API->>DB: Release expired PENDING holds (FOR UPDATE SKIP LOCKED in Postgres)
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
            API->>DB: BEGIN → UPDATE bookings SET status = 'CONFIRMED' → COMMIT
            API-->>Client: 201 Created (Confirmed Receipt)
        else Payment Failed / Error
            API->>DB: BEGIN → UPDATE bookings SET status = 'FAILED'<br/>AND restore available_quantity = available_quantity + qty → COMMIT
            API-->>Client: 402 Payment Required (Tickets Released)
        end
    end
```

### Five Layers of Protection Working Together

1. **Short-Lived Atomic Transactions**: `BEGIN IMMEDIATE` in SQLite (acquires write lock upfront to eliminate upgrade deadlocks) and row-level atomic updates in PostgreSQL (`UPDATE ... WHERE available_quantity >= $1 RETURNING *`).
2. **Guarded Conditional Decrement**: Inventory check and decrement execute in **one atomic SQL statement**. If `0` rows match, the transaction throws `InsufficientInventoryError` and rolls back every tier in a multi-tier order (all-or-nothing).
3. **Database-Level Invariants (`CHECK` & `UNIQUE`)**:
   - `CHECK (available_quantity >= 0 AND available_quantity <= total_quantity)` prevents negative inventory at the storage engine layer.
   - `UNIQUE (idempotency_key)` guarantees duplicate retries can never create duplicate booking rows (handling Postgres SQLSTATE `23505` races cleanly).
4. **No DB Locks Held During External I/O + Hold Expiration Reaper**:
   - Payment executes in Phase 2 *outside* any database lock so slow payment gateways never block other buyers.
   - If the server crashes between Phase 1 and Phase 3, `expires_at` ensures abandoned `PENDING` holds are reclaimed cleanly (`FOR UPDATE SKIP LOCKED` in PostgreSQL allows multiple API pods to run hold reapers simultaneously without blocking each other).
5. **Idempotency-Key + Payload Fingerprint + Canonical Lock Ordering**:
   - Re-sending the same `Idempotency-Key` replays the original receipt without deducting more inventory or double-charging.
   - Reusing the same key with a different payload returns `422 Unprocessable Entity`.
   - Multi-tier items are sorted deterministically (`FRONT_ROW` → `GA` → `VIP`) so concurrent multi-tier bookings acquire locks in identical order and cannot deadlock.

---

## Summary of Trade-offs & Decisions

| Decision | Chosen Approach | Alternative Considered | Why We Chose It (Trade-off) |
| :--- | :--- | :--- | :--- |
| **Dual Transactional Store** | `BookingStore` interface with zero-setup SQLite default + PostgreSQL (`pg`) via `DATABASE_URL` / Docker Compose | SQLite-only or Postgres-only | Evaluators can run `npm run dev` with zero setup OR `docker compose up` against real PostgreSQL 16. Keeps core concurrency logic identical across both stores. |
| **Locking Strategy** | 3-Phase Reserve (`PENDING`) → Async Pay → Confirm/Release | Holding a DB transaction open during payment, or in-memory JS mutex | Holding DB locks during payment destroys throughput and exhausts connection pools; an in-memory JS mutex fails across multiple Node instances. |
| **Live Availability UX** | Server-Sent Events (`GET /api/tickets/stream`) | Polling every 2s or full WebSockets (Socket.io) | Inventory updates are strictly server → client. SSE uses native HTTP + browser `EventSource` with zero dependencies and cleaner proxy compatibility. At scale, backed by Redis Pub/Sub across API pods. |
| **Inventory Model** | Counter-based tier inventory (`available_quantity`) | Individual seat rows (`seat_1` .. `seat_10000`) | Assignment specifies tier quantities rather than a seat map. Counter updates are simpler and faster; at extreme flash-sale scale (50k concurrent buyers), we shard hot tier counters into buckets. |
| **Money Representation** | Integer cents (`priceCents`, `totalCents`) | Floating-point dollars | Eliminates IEEE-754 floating-point rounding bugs (`0.1 + 0.2 !== 0.3`). |
| **Observability** | `X-Request-Id` header + structured JSON latency logs | Plain `console.log` text | Enables request correlation across load balancers/microservices and direct p95 latency SLO tracking. |

---

## Scaling Architecture (Non-Functional Requirements)

> Locally the app runs as a single Node + SQLite (or Docker + PostgreSQL) stack; below is the production architecture designed to meet the stated targets.

### High-Level Production Architecture

```mermaid
flowchart LR
    Users["Global Users (1M DAU / 50k Peak)"] --> Edge["Global Anycast CDN + WAF + Edge Rate Limiter / Waiting Room"]
    Edge -->|Static React SPA| CDN["Edge Asset Cache"]
    Edge -->|GET /api/tickets + SSE| ReadRegion["Regional API Clusters (Multi-Region)"]
    ReadRegion --> RedisRead["Regional Redis Cache + Pub/Sub (1-2s TTL)"]
    RedisRead -->|Cache Miss| PGReplica["Regional Postgres Read Replicas"]

    Edge -->|POST /api/bookings<br/>Private Backbone| HomeRegion["Event Home Region (Active-Active Multi-AZ)"]
    HomeRegion --> PgBouncer["PgBouncer Connection Pool"]
    PgBouncer --> PGPrimary["PostgreSQL Primary (Sync Standby in AZ-2/AZ-3)"]
    HomeRegion --> Pay["Payment Provider (Stripe/Adyen) + Circuit Breaker"]
    HomeRegion --> Queue["Kafka / SQS (Async Emails, Receipts, Analytics)"]
    Reaper["Hold-Expiration Workers (SKIP LOCKED)"] --> PGPrimary
```

### 1. Availability Target: Four Nines (`99.99%` ≤ 52.6 min downtime/year)
- **Eliminate Single Points of Failure (Multi-AZ Active-Active)**:
  - Stateless Node.js API containers run across **≥ 3 Availability Zones** behind a regional load balancer with readiness probes (`/api/health`) and graceful shutdown (`SIGTERM`).
  - **PostgreSQL HA**: Primary instance with a **synchronous standby** in a second AZ (`RPO = 0`, automated failover `< 30s`) plus an asynchronous replica in a third AZ and continuous WAL archiving to durable object storage.
- **Multi-Region Failover**:
  - Global Load Balancer / Anycast DNS monitors regional health and automatically fails traffic over to a warm secondary region if an entire region degrades.
- **Resilience & Blast-Radius Control**:
  - Circuit breakers & strict timeouts around external payment gateways.
  - Zero-downtime rolling / blue-green deployments with backward-compatible expand-contract DB migrations.
  - Synthetic canary bookings + SLO burn-rate alerts using the structured latency logs and `X-Request-Id` traces.

### 2. Scale Target: `1,000,000 DAU` & Peak `50,000 Concurrent Users`
Ticketing traffic is **extremely read-heavy and bursty** (95%+ reads during a concert drop, followed by short write spikes):
- **Absorbing Read Traffic (95%+ of 50k concurrent users)**:
  - Frontend assets served from global CDN edge.
  - `GET /api/tickets` served from **regional Redis caches** (short 1–2s TTL or event-driven invalidation) with **PostgreSQL Read Replicas** behind them; SSE fan-out across regional API pods powered by **Redis Pub/Sub**. 50,000 concurrent browsers never touch the primary write database.
- **Handling Write Spikes Without Collapsing the Database**:
  - **Edge Queue / Virtual Waiting Room**: Admits buyers to checkout at a controlled token-bucket rate during viral drops.
  - **Connection Pooling (`PgBouncer` in transaction mode)**: Multiplexes tens of thousands of client connections onto ~100–200 active Postgres connections.
  - **Eliminating Hot-Row Contention (Counter Sharding)**: Under 50k concurrent writes for `GA`, updating 1 single `ticket_tiers` row serializes writes on one row lock. At scale, split `GA` inventory into **N buckets** (e.g., 16 rows: `GA_0`..`GA_15`, each holding 1/16th of tickets). Checkout targets a random bucket (`WHERE available_quantity >= qty`) and falls back to another bucket if empty — multiplying write throughput by **16×** with strict ACID safety.
  - **Async Non-Critical Side Effects**: Confirmation emails, QR ticket PDFs, and analytics are published via a **Transactional Outbox → Kafka/SQS** so checkout never waits on downstream services.

### 3. Performance Target: Booking Request `p95 < 500ms`
| Step | Target Latency (p95) | How We Keep It Fast |
| :--- | :--- | :--- |
| Global Edge TLS + Routing over Cloud Backbone | `40 – 80 ms` | Terminate TLS at nearest Edge PoP; route to home region over persistent HTTP/2 keep-alive connections |
| API Validation + `Idempotency-Key` Lookup | `5 – 15 ms` | Fast in-process Zod validation + indexed `UNIQUE` key lookup |
| Phase 1 Atomic Inventory Reserve (Postgres) | `10 – 25 ms` | Single indexed `UPDATE ... WHERE available_quantity >= $1 RETURNING *` on sharded tier bucket; zero long locks |
| Payment Processing | `150 – 280 ms` *(or decoupled)* | **Key production pattern**: Split checkout into **Two-Step Reserve & Pay**: `POST /api/holds` reserves tickets in **`< 120ms p95`**, then the browser pays Stripe/Adyen directly and an async webhook confirms the booking. Even with synchronous payment capture, total p95 stays `< 450ms`. |
| Phase 3 Confirm Update + Response | `10 – 20 ms` | Single primary-key `UPDATE` + outbox insert |
| **Total Booking Request p95** | **`< 150 ms` (2-step) / `< 420 ms` (sync)** | Comfortably under the **500 ms** p95 SLA |

### 4. Supporting Global Users (Consistency vs. Latency)
- **Single-Leader Home Region per Event**: Concerts have a single physical venue and bounded inventory. Rather than slow cross-region distributed two-phase commits, each event is owned by a single **Home Region** database cluster (partitioned by `event_id`).
- Global users get **fast local reads** (CDN + regional Redis replicas) and **strongly consistent writes** routed over private cloud backbone (AWS Global Accelerator / Google Cloud Global LB) to the event's home region.
- All prices are stored as integer **USD cents** (`currency: 'USD'`) and event timestamps are stored in **UTC ISO-8601**, formatted into each buyer's local timezone in the browser.
