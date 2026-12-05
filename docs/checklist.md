# Requirements checklist

Every requirement in the brief, where it is met, and the evidence. Status as of the final run (see the bottom).

## Environment

| Requirement | Status | Where / evidence |
|---|---|---|
| Fresh clone to the whole platform (services, workers, stores, broker, object store, simulators, demo data) with one command | Met | `docker compose up -d --build`; `seed` service creates `demo-2027` |
| Run more than one copy of any worker | Met | every worker is its own Compose service; `--scale`; card-worker-bulk, scorer, sms-sender run 2 by default |
| Stop, kill or restart any single component and watch the rest cope | Met | scenarios 4, 11, 13 kill workers; 12 stops evaluation, scorers and results; README commands |
| Tests, scenario runner and load test run the same way | Met | `docker compose run --rm tests` · `scenario <n>` · `load` |
| Simulators with fault switches: gateway, SMS, WhatsApp, scanning hub, department | Met | `simulators/`: slow replies, duplicate/held/dropped callbacks, lying status, refund timeouts; 100/s limit and 2% silent drops; late receipts and outage; broken uploads, duplicate batches, illegible and corrupt sheets; endpoints down per department |
| Deployed at a public URL with demo data and a login for each role | Met | https://20-219-78-87.sslip.io; seed; 7 role logins |

## Architecture

| Requirement | Status | Where / evidence |
|---|---|---|
| Services own their data, talk through events; no service reads another's database | Met | 6 services + ops; one Postgres database and login per service with `REVOKE CONNECT` (tested: denied) |
| Bulk work in workers fed by queues; each scales alone; retries with back-off; somewhere for failing messages | Met | 7 job queues; 5 s/30 s/5 min TTL retry queues; DLQ per queue; delivery limit; `replay-dlq` |
| Priorities: urgent work never waits behind bulk | Met | separate `cards.generate.urgent` queue and worker (scenario 5) |
| Back-pressure | Met | prefetch limits; Redis-shared SMS rate; retries park work when a dependency is down (SeaweedFS incident) |
| State and announced events never disagree, even on a crash between them | Met | transactional outbox; messaging tests incl. relay crash |
| Consumers cope with duplicates, late, out-of-order, older or newer shapes | Met | inbox; aggregate versions and timestamps; event readers v1/v2 (scenario 17) |
| Long-running processes coordinated through events, with a clear answer on failure | Met | revision coordinator: rescoring → blocked (with reason) → normalised → `marks.normalised` → results; retries each pass; nothing published from a partial state |
| Files in object storage, not the database | Met | SeaweedFS (S3): photos, admit cards, sheet images |
| Read models for card status, result lookups and QR checks, rebuildable, up when services are not | Partly | result lookups: public-read (scenario 12, 18). Card status and QR checks are served by allocation, not yet a separate read model |
| Answer keys and normalisation are versioned data | Met | `key_sets`/`answer_keys`; `normalisation_versions` with statistics and input hash |
| Time can be told | Met | per-cycle clock; `cycle.clock_set`; scenario 1 jumps an hour |
| Every request, job and event traceable from one id | Met | `traceId` in every envelope and log line; `x-trace-id` header |

## Invariants

| # | Invariant | Enforced by | Checked by |
|---|---|---|---|
| 1 | Fee charged once; upheld objection refunded exactly once | unique open/paid order per purpose+reference; ledger unique (order, kind, item); idempotency keys | scenarios 1, 9; registration invariant endpoint |
| 2 | No centre-shift over capacity | seats are rows; composite foreign key; unique seat per run | scenarios 2, 3; property tests; allocation endpoint |
| 3 | One seat each; rerun identical | unique candidate per run; pure algorithm; base + amendments; fingerprints | scenarios 2, 3; property tests |
| 4 | No sheet lost or scored twice | content hash unique; one score per (sheet, key version); manifest tracking | scenarios 7, 11; evaluation endpoint |
| 5 | Marks trace to sheet image, key version, normalisation version | score rows carry the sheet hash and key version; normalised marks carry both versions | scenario 7, 10; evaluation endpoint |
| 6 | Published only when final; nothing before the minute | publication gate; read model visibility by time | scenarios 8, 12; results endpoint |
| 7 | No silent change; numbered revisions with reasons, visible | immutable fingerprinted revisions; recorded changes; candidate history; department messages | scenarios 14, 18; results endpoint |
| 8 | Replaced card or selection invalid everywhere, including QR | superseded cards; live QR check; revisions supersede selections | scenarios 3, 5; allocation endpoint |
| 9 | Notified on at least one channel, never twice on one | one notification per news; one delivery per (notification, channel), claimed first | scenarios 3, 13, 14; notification endpoint |
| 10 | Nobody sees another's details, photo or sheet | role logins; id + date of birth for results (wrong pair = "no result"); masked QR | scenarios 5, 12 |

## Scenarios

See the table in [solution.md](solution.md#6-scenario-status): all 18 have automated tests, run through the runner.

## Testing

| Requirement | Status | Where |
|---|---|---|
| Automated tests for every scenario and invariant, including failure cases | Met | `tests/scenarios/*`, `packages/messaging/test`, unit and property tests |
| Scenario runner: one command, injects faults, checks every invariant, repeatable from a seed | Met | `scenarios/run.mjs` (`--seed`), ops invariant report |
| At least one invariant tested with random sequences | Met | fast-check: allocation (invariants 2, 3), amendments, scoring |
| Scaled-down load test of result lookups with numbers and the struggle point | Met | `load/results-lookup.js`; numbers in operations.md |

## Tech stack

| Required | Used |
|---|---|
| React with Vite | `apps/web` |
| Node.js, Express, TypeScript | all services and workers |
| PostgreSQL with Prisma or Drizzle and proper migrations | Drizzle; numbered migrations per service, applied on start under an advisory lock |
| Redis | SMS rate limit, result cache |
| Broker and queues: our choice, defended | RabbitMQ (solution.md ADR-1) |
| S3-compatible object storage, local | SeaweedFS |
| Additions, each justified | zod (validating messages), pino (JSON logs), pdfkit + qrcode (cards), AWS S3 SDK, fast-check, Vitest, k6, Caddy |

## Deliverables

| Deliverable | Status |
|---|---|
| Source code, simulators, tests, runner, load test, meaningful commits | In the repository |
| README: one-command setup, tests, runner, load test, scaling, logins, live URL, video link, document index | README.md (video link added by the candidate) |
| Solution document | docs/solution.md |
| OpenAPI for every public and department endpoint; event and queue catalogue incl. department verification | docs/openapi.yaml, docs/events.md |
| Operations document | docs/operations.md |
| Live deployment with demo data and role logins | https://20-219-78-87.sslip.io |
| Walkthrough video (3 min) | recorded by the candidate |
