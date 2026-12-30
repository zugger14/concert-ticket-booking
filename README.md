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

## Database Schema & Invariants

Both `SqliteBookingStore` and `PostgresBookingStore` enforce the exact same relational schema and database-level safety invariants so overselling and duplicate booking creation are impossible even at the storage layer:

```mermaid
erDiagram
    TICKET_TIERS ||--o{ BOOKING_ITEMS : "referenced by"
    BOOKINGS ||--|{ BOOKING_ITEMS : "contains"

    TICKET_TIERS {
        text id PK "VIP | FRONT_ROW | GA"
        text name
        text description
        int price_cents "CHECK (price_cents > 0)"
        int total_quantity "CHECK (total_quantity >= 0)"
        int available_quantity "CHECK (0 <= available <= total)"
        timestamp updated_at
    }

    BOOKINGS {
        text id PK "BK-XXXXXXXXXX"
        text idempotency_key UK "UNIQUE retry guard"
        text request_hash "SHA-256 payload fingerprint"
        text user_name
        text user_country
        text status "PENDING | CONFIRMED | FAILED | EXPIRED"
        text currency "USD"
        int total_cents "Integer cents (no float bugs)"
        text payment_reference "Nullable PAY-..."
        text failure_reason "Nullable"
        timestamp created_at
        timestamp updated_at
        timestamp expires_at "Indexed with status for hold reaper"
    }

    BOOKING_ITEMS {
        int id PK
        text booking_id FK "ON DELETE CASCADE"
        text tier_id FK
        int quantity "CHECK (quantity > 0)"
        int unit_price_cents "Snapshot of tier price at purchase"
    }
```

### Booking State Lifecycle

Every booking follows a strict state machine so reserved tickets can never leak or be double-confirmed:

```mermaid
stateDiagram-v2
    [*] --> PENDING : Phase 1 Atomic Reserve (available -= qty, 5m TTL)
    PENDING --> CONFIRMED : Phase 3 Payment Succeeded
    PENDING --> FAILED : Phase 3 Payment Failed (atomic rollback, available += qty)
    PENDING --> EXPIRED : Hold TTL Elapsed (reaper restores available += qty)
    CONFIRMED --> [*]
    FAILED --> [*]
    EXPIRED --> [*]
```

---

## Consistency & Concurrency: How Double-Booking Is Prevented

### Why a Naive Implementation Fails (TOCTOU Race Condition)

When two buyers click **Book** at the same millisecond for the last remaining VIP ticket, a naive check-then-act flow yields control during `await payment()` and double-books:

```mermaid
sequenceDiagram
    participant A as Buyer A (Japan)
    participant B as Buyer B (Brazil)
    participant API as Naive API
    participant DB as Database (VIP = 1)

    A->>API: Book 1 VIP
    API->>DB: SELECT available_quantity
    DB-->>API: Returns 1
    Note over API: Awaits payment (150ms)...

    B->>API: Book 1 VIP (arrives 10ms later)
    API->>DB: SELECT available_quantity
    DB-->>API: STILL returns 1!
    Note over API: Both proceed to charge & decrement!

    API->>DB: UPDATE qty = qty - 1 (for A) -> 0
    API->>DB: UPDATE qty = qty - 1 (for B) -> -1 (DOUBLE BOOKED!)
```

### Our Solution: 3-Phase Atomic Reserve → Async Pay → Confirm / Release

```mermaid
sequenceDiagram
    participant Client
    participant API as Node.js API
    participant DB as Transactional DB (SQLite / Postgres)
    participant Pay as Payment Gateway
    participant SSE as Live SSE Subscribers

    Client->>API: POST /api/bookings (Idempotency-Key)
    rect rgb(235, 248, 255)
        Note over API,DB: Phase 1 — Short Atomic Reservation (< 5ms)
        API->>DB: BEGIN (IMMEDIATE in SQLite / row locks in Postgres)
        API->>DB: Release expired PENDING holds (FOR UPDATE SKIP LOCKED in Postgres)
        API->>DB: Check Idempotency-Key (replay / block in-flight / reject mismatch)
        API->>DB: UPDATE ticket_tiers SET available_quantity = available_quantity - qty WHERE id = ? AND available_quantity >= ?
        API->>DB: INSERT bookings (status = 'PENDING', expires_at = now + 5m)
        API->>DB: COMMIT (lock released!)
    end
    API-->>SSE: Broadcast updated catalog snapshot

    Note over API,Pay: Phase 2 — Async Payment (NO DB lock held)
    API->>Pay: charge(amountCents, USD)

    rect rgb(236, 253, 245)
        Note over API,DB: Phase 3 — Atomic Confirm or Compensate (< 5ms)
        alt Payment Succeeded
            API->>DB: BEGIN -> UPDATE bookings SET status = 'CONFIRMED' -> COMMIT
            API-->>Client: 201 Created (Confirmed Receipt)
        else Payment Failed / Error
            API->>DB: BEGIN -> UPDATE bookings SET status = 'FAILED' + restore available_quantity -> COMMIT
            API-->>SSE: Broadcast restored inventory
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

### 1. Global CDN & Read/Write Separation (1M DAU / 50k Concurrent Users / Global Buyers)

Ticketing traffic is **95%+ read-heavy** (fans refreshing availability) with short, intense write bursts. Separating reads from writes at the global edge keeps static UI and catalog views fast anywhere on Earth while guaranteeing strict linearizable consistency on booking writes:

```mermaid
flowchart LR
    subgraph GlobalUsers["Global Buyers (1M DAU / 50k Peak Concurrent)"]
        US["Buyers — Americas"]
        EU["Buyers — Europe / Africa"]
        AP["Buyers — Asia-Pacific"]
    end

    US & EU & AP --> Edge["Global Anycast CDN + WAF + Edge Rate Limiter / Waiting Room"]

    Edge -->|"Static React SPA (< 30ms)"| CDN["Edge PoP Asset Cache"]

    subgraph ReadPath["Read Path — Local to Each Region (95%+ of Traffic)"]
        Edge -->|"GET /api/tickets & SSE"| RegAPI["Nearest Regional API Cluster"]
        RegAPI --> RegRedis["Regional Redis Cache (1-2s TTL) + Pub/Sub"]
        RegRedis -->|"Cache Miss"| RegReplica["Regional Postgres Read Replica"]
    end

    subgraph WritePath["Write Path — Event Home Region (Strong Consistency)"]
        Edge -->|"POST /api/bookings (Private Cloud Backbone)"| HomeAPI["Home Region API Pods (Multi-AZ)"]
        HomeAPI --> PgBouncer["PgBouncer Pool (Transaction Mode)"]
        PgBouncer --> PrimaryDB["PostgreSQL Primary"]
        HomeAPI --> Payment["Stripe / Adyen (Circuit Breaker)"]
        PrimaryDB -.->|"Async Replication + CDC"| RegReplica
        HomeAPI -->|"Transactional Outbox"| Queue["Kafka / SQS (Emails, PDFs, Analytics)"]
    end
```

- **Why CDN + Regional Reads?** Static React/CSS/JS bundles are cached at edge PoPs worldwide (`< 30ms`). `GET /api/tickets` hits nearest regional Redis (1–2s TTL) backed by Postgres Read Replicas, and SSE updates fan out across regional pods via **Redis Pub/Sub** — so 50,000 concurrent browsers never touch the primary write database.
- **Why Single-Leader Home Region for Writes?** Concerts have a single physical venue and bounded inventory. Partitioning by `event_id` and routing checkout writes over private cloud backbone (AWS Global Accelerator / Google Cloud Global LB) to the event's home region avoids slow, fragile cross-region two-phase commits while guaranteeing strict zero double-booking.
- **Global Formatting**: All money is stored as integer **USD cents** (`currency: 'USD'`) and event times in **UTC ISO-8601**, rendered in each buyer's local timezone in the browser.

### 2. Eliminating Hot-Row Contention at 50k Peak Writes (Counter Sharding)

Under a flash sale where thousands of users buy `General Admission (GA)` simultaneously, updating a single `ticket_tiers` row forces PostgreSQL to serialize every write on one row lock. Splitting high-volume tier inventory into **N shards/buckets** multiplies write throughput while keeping full ACID guarantees:

```mermaid
flowchart LR
    Buyers["50,000 Peak Buyers (POST /api/bookings for GA)"] --> WaitingRoom["Edge Waiting Room / Token-Bucket Rate Limiter"]
    WaitingRoom --> Router["Checkout Service (Picks Random Bucket)"]
    Router --> B0["Bucket GA_0 (1000 seats)"]
    Router --> B1["Bucket GA_1 (1000 seats)"]
    Router --> B2["Bucket GA_2 (1000 seats)"]
    Router --> B15["Bucket GA_15 (1000 seats)"]
    B0 & B1 & B2 & B15 -->|"Fallback to next non-empty bucket if 0 rows updated"| Result["16x Write Throughput + Strict ACID (0 Overselling)"]
```

### 3. High Availability Architecture: Four Nines (`99.99%` ≤ 52.6 min downtime/year)

Achieving `99.99%` requires eliminating every single point of failure across compute, database, and external dependencies:

```mermaid
flowchart TB
    DNS["Global Anycast DNS / Load Balancer (Health Checks on /api/health)"]

    subgraph Region1["Primary Region (Active-Active Multi-AZ)"]
        LB["Regional L7 Load Balancer"]
        subgraph AZ1["Availability Zone 1"]
            API1["Stateless API Pods"]
            PGPrimary["PostgreSQL Primary (Read/Write)"]
        end
        subgraph AZ2["Availability Zone 2"]
            API2["Stateless API Pods"]
            PGSync["PostgreSQL Synchronous Standby (RPO = 0, Failover < 30s)"]
        end
        subgraph AZ3["Availability Zone 3"]
            API3["Stateless API Pods"]
            PGAsync["PostgreSQL Read Replica"]
            Reaper["Hold-Reaper Workers (FOR UPDATE SKIP LOCKED)"]
        end
        LB --> API1 & API2 & API3
        API1 & API2 & API3 --> PGPrimary
        PGPrimary -->|"Synchronous Replication"| PGSync
        PGPrimary -->|"Async Replication"| PGAsync
        Reaper --> PGPrimary
    end

    subgraph Region2["Secondary Region (Warm Failover)"]
        DRAPI["Standby API Cluster"]
        DRDB["Cross-Region Async Replica (Promotable)"]
        WAL["Continuous WAL Archive (Object Storage)"]
    end

    DNS -->|"Primary Traffic"| LB
    DNS -.->|"Automatic Failover on Region Outage"| DRAPI
    PGPrimary -.->|"Async Cross-Region Stream"| DRDB
    PGPrimary -.->|"PITR Backup"| WAL
```

- **Multi-AZ Active-Active Compute**: Stateless Node.js pods run across ≥ 3 AZs with `/api/health` readiness probes, auto-scaling, and graceful `SIGTERM` draining.
- **Zero-Data-Loss Database Failover**: Synchronous standby in AZ-2 guarantees `RPO = 0` with automatic failover in `< 30s`, backed by continuous WAL archiving for point-in-time recovery.
- **Resilience & Blast-Radius Control**: Circuit breakers & strict timeouts around payment providers, zero-downtime rolling deploys (expand-contract migrations), synthetic canary bookings, and SLO burn-rate alerts powered by `X-Request-Id` structured latency logs.

### 4. Performance Budget: Booking Request `p95 < 500ms`

```mermaid
flowchart LR
    T1["1. Edge TLS + Backbone (40-80ms)"] --> T2["2. Validation + Idempotency (5-15ms)"]
    T2 --> T3["3. Phase 1 DB Reserve (10-25ms)"]
    T3 --> T4["4. Payment Auth (150-280ms or decoupled)"]
    T4 --> T5["5. Phase 3 Confirm + Outbox (10-20ms)"]
```

| Step | Target Latency (p95) | How We Keep It Fast |
| :--- | :--- | :--- |
| Global Edge TLS + Routing over Cloud Backbone | `40 – 80 ms` | Terminate TLS at nearest Edge PoP; route to home region over persistent HTTP/2 keep-alive connections |
| API Validation + `Idempotency-Key` Lookup | `5 – 15 ms` | Fast in-process Zod validation + indexed `UNIQUE` key lookup |
| Phase 1 Atomic Inventory Reserve (Postgres) | `10 – 25 ms` | Single indexed `UPDATE ... WHERE available_quantity >= $1 RETURNING *` on sharded tier bucket; zero long locks |
| Payment Processing | `150 – 280 ms` *(or decoupled)* | **Key production pattern**: Split checkout into **Two-Step Reserve & Pay**: `POST /api/holds` reserves tickets in **`< 120ms p95`**, then the browser pays Stripe/Adyen directly and an async webhook confirms the booking. Even with synchronous payment capture, total p95 stays `< 450ms`. |
| Phase 3 Confirm Update + Response | `10 – 20 ms` | Single primary-key `UPDATE` + outbox insert |
| **Total Booking Request p95** | **`< 150 ms` (2-step) / `< 420 ms` (sync)** | Comfortably under the **500 ms** p95 SLA |
