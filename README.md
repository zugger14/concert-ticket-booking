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

You can also benchmark a live Docker/PostgreSQL or deployed AWS instance directly (override parallel workers with `CONCURRENCY`, default `50`):
```bash
API_URL=http://localhost:4000 CONCURRENCY=50 npm run load-test
API_URL=https://<your-cloudfront-domain> CONCURRENCY=25 npm run load-test
```

---

## Project Structure

```text
concert-ticket-booking/
├── .github/workflows/ci.yml        # GitHub Actions CI: typecheck, tests, load-test, build, terraform validate
├── docs/diagrams/                  # High-resolution architecture, DB, concurrency & HA diagrams
├── infra/terraform/                # AWS Infrastructure as Code (CloudFront CDN, WAF, ECS, Multi-AZ RDS, Redis, SQS)
│   ├── versions.tf                 # Terraform & dual AWS providers (primary region + us-east-1 for CloudFront WAF)
│   ├── variables.tf                # Environment & capacity toggles
│   ├── network.tf                  # 3-AZ VPC, public/private/data subnets, NAT, least-privilege Security Groups
│   ├── database.tf                 # RDS PostgreSQL 16 (Multi-AZ), RDS Proxy, Read Replica, Secrets Manager
│   ├── cache_and_queue.tf          # ElastiCache Redis (cache + SSE Pub/Sub) & SQS + DLQ
│   ├── compute.tf                  # ECR, ALB (/api/health), ECS Fargate rolling service + Auto Scaling
│   ├── cdn_frontend.tf             # Private S3 (OAC), CloudFront CDN (/ + /api/*), AWS WAFv2 rate limiting
│   ├── observability.tf            # CloudWatch Logs + p95 < 500ms, 5xx, RDS CPU & DLQ SLO alarms
│   ├── outputs.tf                  # CloudFront URL, ALB DNS, ECR URL, DB/Redis/SQS endpoints
│   └── environments/               # dev.tfvars (low-cost) & prod.tfvars (full 99.99% HA)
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

## Database Schema, Invariants & Booking State Lifecycle

Both `SqliteBookingStore` and `PostgresBookingStore` enforce the exact same relational schema and database-level safety invariants so overselling and duplicate booking creation are impossible even at the storage layer:

![Database Schema, Invariants & Booking State Lifecycle](docs/diagrams/01-database-schema.png)

---

## Consistency & Concurrency: How Double-Booking Is Prevented

When two buyers click **Book** at the same millisecond for the last remaining VIP ticket, a naive check-then-act flow yields control during `await payment()` and double-books. Our **3-Phase Atomic Reserve → Async Payment → Confirm / Compensate** flow eliminates that race condition without holding database locks across network I/O:

![Naive Race Condition vs 3-Phase Atomic Reserve Architecture](docs/diagrams/02-concurrency-race-vs-3phase.png)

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

![Global CDN & Read/Write Separation Architecture](docs/diagrams/03-global-cdn-architecture.png)

- **Why CDN + Regional Reads?** Static React/CSS/JS bundles are cached at edge PoPs worldwide (`< 30ms`). `GET /api/tickets` hits nearest regional Redis (1–2s TTL) backed by Postgres Read Replicas, and SSE updates fan out across regional pods via **Redis Pub/Sub** — so 50,000 concurrent browsers never touch the primary write database.
- **Why Single-Leader Home Region for Writes?** Concerts have a single physical venue and bounded inventory. Partitioning by `event_id` and routing checkout writes over private cloud backbone (AWS Global Accelerator / Google Cloud Global LB) to the event's home region avoids slow, fragile cross-region two-phase commits while guaranteeing strict zero double-booking.
- **Global Formatting**: All money is stored as integer **USD cents** (`currency: 'USD'`) and event times in **UTC ISO-8601**, rendered in each buyer's local timezone in the browser.

### 2. Eliminating Hot-Row Contention at 50k Peak Writes (Counter Sharding)

Under a flash sale where thousands of users buy `General Admission (GA)` simultaneously, updating a single `ticket_tiers` row forces PostgreSQL to serialize every write on one row lock. Splitting high-volume tier inventory into **N shards/buckets** multiplies write throughput while keeping full ACID guarantees:

![Eliminating Hot-Row Contention via Counter Sharding](docs/diagrams/04-hot-row-sharding.png)

### 3. High Availability Architecture: Four Nines (`99.99%` ≤ 52.6 min downtime/year)

Achieving `99.99%` requires eliminating every single point of failure across compute, database, and external dependencies:

![High Availability Four Nines 99.99% Multi-AZ and Multi-Region Failover Topology](docs/diagrams/05-high-availability-9999.png)

- **Multi-AZ Active-Active Compute**: Stateless Node.js pods run across ≥ 3 AZs with `/api/health` readiness probes, auto-scaling, and graceful `SIGTERM` draining.
- **Zero-Data-Loss Database Failover**: Synchronous standby in AZ-2 guarantees `RPO = 0` with automatic failover in `< 30s`, backed by continuous WAL archiving for point-in-time recovery.
- **Resilience & Blast-Radius Control**: Circuit breakers & strict timeouts around payment providers, zero-downtime rolling deploys (expand-contract migrations), synthetic canary bookings, and SLO burn-rate alerts powered by `X-Request-Id` structured latency logs.

### 4. Performance Budget: Booking Request `p95 < 500ms`

![Booking Request Latency Budget p95 Under 500ms](docs/diagrams/06-latency-budget-p95.png)

| Step | Target Latency (p95) | How We Keep It Fast |
| :--- | :--- | :--- |
| Global Edge TLS + Routing over Cloud Backbone | `40 – 80 ms` | Terminate TLS at nearest Edge PoP; route to home region over persistent HTTP/2 keep-alive connections |
| API Validation + `Idempotency-Key` Lookup | `5 – 15 ms` | Fast in-process Zod validation + indexed `UNIQUE` key lookup |
| Phase 1 Atomic Inventory Reserve (Postgres) | `10 – 25 ms` | Single indexed `UPDATE ... WHERE available_quantity >= $1 RETURNING *` on sharded tier bucket; zero long locks |
| Payment Processing | `150 – 280 ms` *(or decoupled)* | **Key production pattern**: Split checkout into **Two-Step Reserve & Pay**: `POST /api/holds` reserves tickets in **`< 120ms p95`**, then the browser pays Stripe/Adyen directly and an async webhook confirms the booking. Even with synchronous payment capture, total p95 stays `< 450ms`. |
| Phase 3 Confirm Update + Response | `10 – 20 ms` | Single primary-key `UPDATE` + outbox insert |
| **Total Booking Request p95** | **`< 150 ms` (2-step) / `< 420 ms` (sync)** | Comfortably under the **500 ms** p95 SLA |

#### How to Measure Latencies (Local & Deployed AWS)
- **End-to-End p50 / p95 / p99 Benchmark (200 Concurrent Requests):**
  ```bash
  npm run load-test                                                             # Local server (default CONCURRENCY=50)
  API_URL=https://<your-cloudfront-domain> CONCURRENCY=25 npm run load-test     # Deployed AWS stack (25 parallel workers)
  ```
- **Server-Side API + DB Latency (Structured JSON CloudWatch Logs, excluding client RTT):**
  ```bash
  aws logs tail /ecs/concert-tickets-dev-backend --region us-east-1 --since 15m --format short
  ```
- **ALB p95 SLO Alarm Status (`TargetResponseTime` p95 > 0.5s):**
  ```bash
  aws cloudwatch describe-alarms \
    --region us-east-1 \
    --alarm-names concert-tickets-dev-api-p95-latency-high \
    --query 'MetricAlarms[0].{State:StateValue,ThresholdSec:Threshold,Metric:MetricName,Stat:ExtendedStatistic}'
  ```
- **Single-Request Network Breakdown (`curl` DNS / TCP / TLS / TTFB / Total):**
  ```bash
  curl -s -o /dev/null \
    -w "DNS: %{time_namelookup}s | TCP: %{time_connect}s | TLS: %{time_appconnect}s | TTFB: %{time_starttransfer}s | Total: %{time_total}s\n" \
    https://<your-cloudfront-domain>/api/tickets
  ```
- **Browser DevTools:** Open **Network → Waterfall** while booking to inspect client-side TTFB alongside the `X-Request-Id` response header that correlates directly with CloudWatch logs.

---

## AWS Infrastructure as Code (Terraform)

To bridge the production architecture above with real deployable cloud infrastructure, [`infra/terraform/`](infra/terraform/) defines the complete AWS stack in validated Terraform HCL with two environment profiles:

| Layer | Terraform File | AWS Resources Provisioned |
| :--- | :--- | :--- |
| **Global Edge & Frontend** | `cdn_frontend.tf` | Private S3 bucket (Origin Access Control), global **CloudFront CDN** (`/` → S3 SPA, `/api/*` → ALB with caching disabled for bookings/SSE), **AWS WAFv2** IP rate-limiting & OWASP rules (`us-east-1` aliased provider) |
| **Networking & Security** | `network.tf` | Multi-AZ VPC (3 tiers: public edge, private app, isolated private data), NAT Gateways, least-privilege Security Groups (`CloudFront → ALB → ECS → RDS Proxy → RDS / Redis`) |
| **Stateless Compute** | `compute.tf` | ECR repository, Multi-AZ ALB (`/api/health` checks, 300s idle timeout for SSE), **ECS Fargate** rolling service (zero-downtime circuit breaker), CPU & ALB request-count Auto Scaling |
| **Transactional Data** | `database.tf` | **RDS PostgreSQL 16** (Multi-AZ synchronous standby `RPO = 0` in `prod`), **RDS Proxy** connection pooling, optional Read Replica, AWS Secrets Manager (`DATABASE_URL` injected into ECS) |
| **Caching & Async Queue** | `cache_and_queue.tf` | **ElastiCache Redis** (Multi-AZ catalog cache + SSE Pub/Sub fan-out in `prod`) and **SQS + Dead-Letter Queue** for async emails/PDFs |
| **SLO Observability** | `observability.tf` | CloudWatch Logs + alarms enforcing **ALB p95 latency > 500ms**, **HTTP 5xx spikes**, **RDS CPU > 80%**, and **SQS DLQ > 0** |

### Validate & Plan Locally (Free — No AWS Resources Created)
```bash
cd infra/terraform
terraform init -backend=false
terraform validate
```

### Deploy / Teardown (Requires Configured AWS Credentials)
```bash
aws configure          # or: aws sso login --profile my-profile
export AWS_PROFILE="default"
cd infra/terraform
terraform init

# Preview low-cost demo environment (~2 AZs, single-AZ RDS)
terraform plan -var-file=environments/dev.tfvars

# Preview full 99.99% HA production environment (3 AZs, Multi-AZ RDS, RDS Proxy, Read Replica, Redis, WAF)
terraform plan -var-file=environments/prod.tfvars

# Apply (only when ready to provision real AWS resources)
terraform apply -var-file=environments/dev.tfvars

# Destroy everything cleanly after a demo to avoid ongoing AWS charges
terraform destroy -var-file=environments/dev.tfvars
```

> **CI Verification:** Every push to `main` automatically runs `terraform fmt -check`, `terraform init -backend=false`, and `terraform validate` in GitHub Actions alongside the backend/frontend test suites and 200-request concurrency benchmark.
