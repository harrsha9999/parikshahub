# Operations

## 1. The deployed setup

| | |
|---|---|
| Live URL | https://20-219-78-87.sslip.io (Let's Encrypt certificate, renewed by Caddy) |
| Machine | Azure `Standard_D2as_v5`: 2 vCPU, 8 GB RAM (+4 GB swap), 64 GB Standard SSD, Ubuntu 24.04, South India |
| Runtime | Docker Compose: the same `docker-compose.yml` as a laptop; 35 containers |
| Secrets | generated on the server with `openssl rand` into `.env` (never committed); SeaweedFS keys in a server-only file |
| Logins | four role logins at Caddy (admin, expert, hub, department); demo passwords in the README only |
| Deploy | `ssh … 'cd ~/parikshahub && git pull && sudo docker compose up -d --build'` |
| Scenario runner on the live system | `ssh … 'cd ~/parikshahub && sudo docker compose run --rm scenario 12'` |

**Database connections.** Each Node process has its own pool sized to its work (public-read API 40, other APIs
20-30, workers 5-12); together they can open ~390 connections, so Postgres runs with `max_connections=500` and pools
close idle connections after 10 s. The default of 100 ran out during a scenario burst and crash-looped a consumer
("too many clients"). `DB_POOL_MAX` overrides a container's pool without a rebuild. In production, put PgBouncer
(transaction pooling) in front of Postgres instead of raising the limit further.

Only Caddy listens on the internet (80, 443). Postgres, RabbitMQ, Redis and SeaweedFS have no public ports; the
Azure network security group allows 22, 80 and 443 only. Memory measured with everything idle: about 2.8 GB.

## 2. Measured numbers (laptop: Apple silicon, Docker with 4 CPUs / 5 GB)

| What | Measured | Extrapolated to the brief's size |
|---|---|---|
| Allocation, 9,00,000 candidates, 450 centres | 65-73 s per run (load 5-15 s, algorithm 10-11 s, write 46-49 s); peak 695 MB allocator, 490 MB Postgres | as measured |
| Admit card PDF | ~22 ms and ~7 KB each, byte-identical on repeat | 9 lakh: 5.5 h on one worker, ~33 min on 10; ~6.3 GB (more with photos) |
| Card status checks during generation | 2,000 checks, 100 at a time: p50 75 ms, p95 246 ms | read model needed at 9 lakh (see limits) |
| Re-scoring | 50,000 sheets in a few seconds with 2 scorers, batches of 500 | 3 lakh: under a minute |
| Result lookups, scoring and results stopped | 3,000 lookups, 100 at a time: p50 16-18 ms, p95 67-79 ms; first result 58-68 ms after the minute | see load test below |
| SMS | 95/s sustained (limit 100/s), 2% silent drops all reached by WhatsApp | 9 lakh by SMS alone: 2.6 h |
| Objections | 12,000 objections, 3,000 payments, 6,000 refunds: 83 s end to end | as measured |

## 3. Load test of result lookups

`docker compose run --rm load` steps the arrival rate up through Caddy against the read model of the demo cycle
(20,000 candidates), 20 s per step. Each lookup is `GET /results/<cycle>/<candidate>?dob=<date>` for a random
candidate. Run on the live server (2 vCPU) over HTTPS, with k6 on the same machine, 5 December 2026:

| Offered | Answered in 20 s | Dropped (no free virtual user) | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|---|
| 100/s | 1,920 | 81 | 1.5 ms | 67 ms | 300 ms | 0% |
| 250/s | 3,630 | 1,371 | 1.8 ms | 662 ms | 2.2 s | 0% |
| 500/s | 4,677 | 5,323 | 5.4 ms | 1.3 s | 2.7 s | 0% |
| 1,000/s | 8,618 | 10,777 | 482 ms | 5.0 s | 9.5 s | 0.02% |
| 2,000/s | 865 | 28,932 | 8.1 s | 16.0 s | 16.6 s | 1.7% |

**Second run, 6 December, k6 on a laptop (so it no longer shares the server's CPU), after removing the per-lookup
database query:**

| Offered | Answered in 20 s | Dropped | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|---|
| 100/s | 1,717 | 285 | 30 ms | 668 ms | 1.5 s | 0% |
| 250/s | 4,941 | 59 | 25 ms | 222 ms | 466 ms | 0% |
| 500/s | 8,273 | 1,728 | 25 ms | 297 ms | 441 ms | 0% |
| 1,000/s | 10,655 | 4,209 | 102 ms | 669 ms | 4.8 s | 0% |
| 2,000/s | 6,835 | 29,382 | 357 ms | 2.5 s | 5.7 s | 0% |

The server answered about 530 lookups/s with no errors, and its CPU stayed under half used (Caddy 27%, public-read 13%,
Postgres 6%, Redis 5%): the limit in this run was the laptop's internet connection, not the server. The server's own
ceiling is therefore above 530/s; measuring it needs a load generator in the same Azure region.

**Where it struggles.** About 250 lookups/s is what this machine sustains: past that, answers stay correct (no errors
up to 1,000/s) but queue up, p95 passes a second, and k6 drops arrivals it has no free user for. At 2,000/s
requests time out. CPU sampled during the 500/s step: k6 79%, Caddy 29% (TLS), public-read 19%, Postgres 15%,
Redis 4% (of 200%). The first thing to run out is the machine's CPU, shared by the load generator and TLS, not
the read model: a lookup is one Redis or primary-key read, and the median stays under 6 ms until the CPU is gone.

**What it means for result day** (~560/s average, 5,000+/s in the first minutes): terminate TLS on a load balancer
or CDN, run public-read replicas across several machines (it is stateless; 20 replicas of this size at ~250/s each
cover 5,000/s with headroom), keep Redis warm before the minute, and put a short CDN cache on the "not published
yet" answer before the minute. The full report of a run is written to `load/results/summary.txt` and `.json`.

## 4. Admit card release day (9 lakh downloads in 48 hours)

- **Load:** 9 lakh in 48 h is ~5 downloads/s on average; plan for 50-100/s at the start (most people come in the
  first hours). Each download is a ~7-50 KB file read from object storage.
- **What scales:** card-worker-bulk replicas (`docker compose up -d --scale card-worker-bulk=10` here; on Kubernetes,
  replicas by `cards.generate.bulk` queue depth). Generation should finish before release: ~33 minutes with 10 workers.
- **What breaks first:** the live queue-position count for "where is my card" (it counts rows); at 9 lakh it must move
  to the read model (counters per batch) or be cached. Then the database connection pool of the allocation API.
- **How queues drain:** bulk batches of 200; a killed worker's batch is redelivered and only missing cards are made;
  urgent reissues have their own queue and worker, so they finish in seconds whatever the bulk backlog.
- **Correctness:** one current card per candidate (unique index); the photo version on every card is checked
  continuously (invariant 8); old QR codes go invalid the moment a card is superseded.

## 5. Result day (20 lakh lookups in the first hour, 9 lakh notifications in 30 minutes)

- **Load:** 20 lakh in an hour is ~560/s on average with a sharp spike at the minute (assume 5,000+/s for the first
  minutes). All of it lands on public-read: its own Postgres table (one primary-key read) and Redis (an immutable
  JSON per candidate per revision).
- **Before the minute:** the revision is already loaded; scale public-read replicas and warm Redis; nothing is
  computed at the minute (visibility is a time comparison).
- **What scales:** public-read replicas (stateless), Redis memory, Postgres read replicas for the read model;
  sms-sender and whatsapp-sender replicas (SMS stays at the vendor's 100/s whatever we add).
- **What breaks first:** CPU: one 2-vCPU machine answers ~250 lookups/s over HTTPS (see the load test), with TLS in
  Caddy the largest server-side cost; then Postgres connections if Redis is cold. With scoring, results, evaluation all stopped, lookups continue (scenario 12).
- **Notifications:** 9 lakh in 30 minutes cannot go by SMS at 100/s, so ~1.7 lakh go by SMS and ~7.3 lakh by WhatsApp
  (by design, planned at queueing time); silent SMS drops fall back to WhatsApp once after the receipt timeout.
- **Correctness of marks and money:** results are only scheduled through the gate; revisions are immutable and
  fingerprinted; corrections are new revisions with reasons. Money: unique indexes and idempotency keys (fees once,
  refunds once per upheld objection); the reconciler settles anything a callback missed.

## 6. Monitoring and alerts

| Signal | Where | Alert when |
|---|---|---|
| Any invariant broken | `GET /api/ops/invariants` (also the console) | any `ok: false` |
| Dead letters | `GET /api/ops/queues` (`deadLettered`) | > 0 |
| Queue backlog | ops queues; RabbitMQ Prometheus metrics on :15692 | a queue growing for 10 minutes |
| Quarantined sheets | `sheet.quarantined` events; error log "ALERT"; evaluation alerts endpoint | any |
| Publication gate blocked | evaluation revisions (`blocked_reason`) | still blocked 1 hour before an announced minute |
| Notifications unreached on both channels | error log "ALERT"; notification summary | > 0 |
| Department webhook failing | `department_messages` attempts; error log after 48 h | attempts > 5 |
| Errors | JSON logs, level 50 | rate above baseline |
| Tracing | every log line and message carries `traceId`; `docker compose logs | grep <traceId>` shows one request across services | — |

## 7. Rough monthly cost

| | Demo (now) | Result-day production (estimate) |
|---|---|---|
| Compute | 1 x D2as_v5: ~$88 (covered by free credit) | managed Kubernetes, 4-8 x 4-vCPU nodes in the event months: $600-1,200 |
| Postgres | in the VM | managed, 4 vCPU / 16 GB + read replica: ~$400 |
| RabbitMQ | in the VM | 3-node quorum cluster on small VMs: ~$200 |
| Redis | in the VM | managed 6 GB: ~$100 |
| Object storage | in the VM (SeaweedFS) | ~150 GB (sheets, cards, photos) + ~100 GB card downloads egress: ~$20 |
| SMS | — | ~1.7 lakh messages per result round at typical Indian bulk rates (Rs 0.15-0.25): Rs 25,000-45,000 |
| WhatsApp | — | ~7.3 lakh utility messages per round (roughly Rs 0.1-0.2 each): Rs 75,000-1,50,000 |

Messaging is the largest variable cost; it is why only the overflow goes to WhatsApp. Prices are rough planning
figures, not quotes.
