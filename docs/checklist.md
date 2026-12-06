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
| Deployed at a public URL with demo data and a login for each role | Met | https://20-219-78-87.sslip.io; seed; 4 role logins (admin, expert, hub, department); everything public is configured on the Admin page |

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
| Read models for card status, result lookups and QR checks, rebuildable, up when services are not | Met | public-read serves result lookups, card status (with queue position), the card PDF and QR checks from its own tables, fed by `admit_card.changed` and the public signing key; rebuildable (`POST /internal/rebuild-cards`). Test: works with allocation and every card worker stopped (invariants-regressions) |
| Answer keys and normalisation are versioned data | Met | `key_sets`/`answer_keys`; `normalisation_versions` with statistics and input hash |
| Time can be told | Met | one clock per exam in every service (`cycle.clock_set` → `cycle_clocks`): publication minute, result visibility, application and payment times, review-claim expiry, SMS/WhatsApp receipt waits, webhook back-off and 48-hour give-up. Test: exam-clock.test.ts moves one exam 11 minutes, then 2 days, with no waiting |
| Every request, job and event traceable from one id | Met | `traceId` in every envelope and log line; `x-trace-id` header |

## Facts and constraints (page 3 of the brief)

| Fact | How it is met | Evidence |
|---|---|---|
| Scale: 9 lakh applicants, 450 centres of 200-1,200 seats, 30 districts, 3 shifts over 2 days | generators default to these; allocation measured at 9 lakh / 450 centres; shifts 1-2 on day 1, shift 3 on day 2 (printed on the card) | scenario 2 full mode: 65-126 s per run, identical rerun |
| Fee Rs 500, full waiver; callback and status query disagree | `fee_paise` default 50,000; waiver settles at once with a zero line; callback and status query go through one function; a reconciler settles timeouts; duplicate captures are refunded | scenario 1; invariant 1 |
| Allocation: 3 district preferences, then application time; accessibility needs | candidates sorted by application time; needs placed first in ground-floor / scribe seats; seats are rows with a foreign key | scenarios 2, 3; property tests |
| Admit cards: PDF with photo, centre, shift, public QR; 9 lakh downloads in 48 h | signed QR (Ed25519), public check page, candidate page with id + date of birth, PDFs in object storage | scenarios 4, 5, 6; live test B3, B8-B11 |
| Paper: 150 questions per shift, different papers, +1 / -0.25 / 0, dropped = +1 for all, multiple correct answers | scoring in quarter marks; answer keys are versioned data per shift | scoring property test; scenario 10 |
| Normalisation formula, 2 decimals | computed in Postgres `numeric`, population standard deviation, rounding half away from zero; SD 0 gives the overall mean | scenario 10; checked by hand on the live site (18.81) |
| Merit: normalised marks, then fewer wrong answers, then earlier date of birth | one `row_number()` with exactly this order | scenarios 14, 18 |
| Result day: 20 lakh lookups in the first hour, 9 lakh notifications in 30 minutes | lookups from a read model with Redis, no database query on the hot path; SMS at 95/s and the rest by WhatsApp, 20 in flight per worker | load test in operations.md; WhatsApp measured at 462/s on one worker (7.3 lakh in ~26 min) |
| Departments: about 40, signed notifications for their posts | any number of departments per cycle; Ed25519-signed webhooks with a gap-free sequence, retried for 48 hours, plus a feed | 40 departments in the demo (scenarios/demo-departments.mjs); scenario 14; live test A2 |

## Invariants

| # | Invariant | Enforced by | Checked by |
|---|---|---|---|
| 1 | Fee charged once; upheld objection refunded exactly once | unique open/paid order per purpose+reference; ledger unique (order, kind, item); idempotency keys | scenarios 1, 9; registration invariant endpoint |
| 2 | No centre-shift over capacity | seats are rows; composite foreign key; unique seat per run | scenarios 2, 3; property tests; allocation endpoint |
| 3 | One seat each; rerun identical | unique candidate per run; pure algorithm; base + amendments; fingerprints | scenarios 2, 3; property tests |
| 4 | No sheet lost or scored twice | content hash unique; one score per (sheet, key version); manifest tracking | scenarios 7, 11; evaluation endpoint |
| 5 | Marks trace to sheet image, key version, normalisation version | score rows carry the sheet hash and key version; normalised marks carry both versions | scenario 7, 10; evaluation endpoint |
| 6 | Published only when final; nothing before the minute | gate needs the final (revised) key, every announced sheet and attendance record; visibility by time | scenarios 8, 12; invariants-regressions test |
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
| Scenario runner: one command, injects faults, checks every invariant, repeatable from a seed | Met | `scenarios/run.mjs --seed N` prints SEED and RUN_ID; every id, phone number and random choice in the tests comes from tests/support/seed.ts; ops invariant report |
| At least one invariant tested with random sequences | Met | fast-check: allocation (invariants 2, 3), sequences of cancellations, sequences of uploads (invariant 4), scoring |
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
| OpenAPI for every public and department endpoint; event and queue catalogue incl. department verification | docs/openapi.yaml: 82 paths; 25 request bodies carry JSON Schemas generated from the zod schemas the services validate with (scripts/openapi-schemas.mjs); docs/events.md |
| Operations document | docs/operations.md |
| Live deployment with demo data and role logins | https://20-219-78-87.sslip.io |
| Walkthrough video (3 min) | recorded by the candidate |

## Final run (5 December 2026)

One command, against the running stack on a laptop (Docker, 4 CPUs / 5 GB), seed 42:

```bash
docker compose run --rm scenario all --seed 42
```

| | Result |
|---|---|
| Scenarios 1-18 | **18 / 18 passed** in one run, 745 s |
| Invariants 1-10 (13 checks, every service, every cycle in the database) | **all hold** |
| Unit, property-based and messaging tests (`npx vitest run packages services`) | **20 / 20 passed** |
| Live deployment, same checks over HTTPS | invariant report all ok; lookups correct; wrong date of birth answers "no result"; staff APIs refuse missing or wrong-role logins |

Per scenario (seconds): 1: 4 · 2: 11 · 3: 151 · 4: 69 · 5: 44 · 6: 46 · 7: 10 · 8: 11 · 9: 102 · 10: 25 · 11: 15 ·
12: 29 · 13: 55 · 14: 62 · 15: 2 · 16: 15 · 17: 3 · 18: 38.

**What running everything back to back found, and the fixes** (each in its own commit):

| Found | Cause | Fix |
|---|---|---|
| Rerunning a 50,000-candidate allocation took 4.5 min to compare | fresh rows had no planner statistics: nested loop, 50,000 x 50,000 | `ANALYZE` after bulk writes (allocation, merit, revisions, normalisation): 0.19 s |
| Publishing 20,000 results took 7 min on the live server | the same, in the merit ranking | the same |
| A consumer crash-looped during a burst | ~390 pooled connections against Postgres' default limit of 100 | `max_connections=500`, `DB_POOL_MAX` override; budget in operations.md |
| Publishing a revised key for 50,000 sheets took 80 s | paging one cycle's sheets walked every cycle's | index `(cycle_id, status, id)`: 13 ms per page |
| A department's new-cycle message was dropped | the department simulator numbered messages per department, not per department and cycle | keyed by cycle, as the sequences are |
| Bulk uploads crawled | SeaweedFS stalled near its 512 MB memory cap | 1 GB |
| Test-only: scenario 14 needed scenario 12's revision; files interfered; vendor counts included other cycles | test set-up | runner includes prerequisites; files run one at a time; vendors count exactly one campaign's references |
