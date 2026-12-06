# ParikshaHub: solution document

ParikshaHub takes a state recruitment exam from application to final selection: fees, centre allocation, admit
cards, answer sheet scanning, scoring, answer key objections, normalisation, result publication and notifications.
It is built so that the ten invariants hold when parts of it crash, repeat, arrive late or arrive out of order.

Contents: 1 requirements we derived · 2 conflicts and open questions · 3 architecture · 4 service and worker
boundaries · 5 decision records · 6 scenario status · 7 known bugs and limitations · 8 where AI was used.

---

## 1. Requirements we derived

The brief gives facts and wishes, not requirements. These are the requirements we wrote down from it, each traced
to its source.

| # | Requirement | From |
|---|---|---|
| R1 | A fee is collected at most once per applicant and purpose, whatever the gateway does (timeouts, duplicate or late callbacks, callback and status query disagreeing). A timeout never means "failed". | Finance, invariant 1, scenario 1 |
| R2 | An upheld objection is refunded exactly once, Rs 100 per question; refunds never exceed what was paid. | Finance, invariant 1, scenario 9 |
| R3 | A centre and shift can never hold more candidates than seats; enforced by the database, not only by code. | Controller, invariant 2 |
| R4 | Allocation is a pure, deterministic function of its input; the input includes every amendment; any rerun gives the identical result (compared by fingerprint). | Controller, invariant 3 |
| R5 | A cancelled centre moves only its own candidates; nobody else's seat changes. | Controller, scenario 3 |
| R6 | Ground-floor and scribe needs are always met; those candidates are seated first. | Controller, scenario 2 |
| R7 | An admit card records the photo version it was built from; a newer photo or a new seat supersedes it; a superseded card is invalid everywhere, including its printed QR. | Last year's old photos, invariant 8, scenarios 3 and 5 |
| R8 | Urgent card work never waits behind the bulk run. | Architecture "priorities", scenario 5 |
| R9 | A sheet is identified by its content (SHA-256): any number of uploads of the same bytes is one sheet, scored once per key version. A broken upload resumes with only what is missing. | Scanning agency, invariant 4, scenario 7 |
| R10 | Unreadable sheets go to people; corrupt files are quarantined and reported; neither blocks the rest. | Scanning agency, scenarios 8 and 16 |
| R11 | An answer key version covers all three shift papers at once (last year a revision reached two shifts). | Last year, subject experts |
| R12 | Every mark traces to its sheet image hash, the key version and the normalisation version. | Invariant 5 |
| R13 | Nothing is published until every sheet is scored against the current key, nothing is unread, in review, quarantined or in conflict, and every centre that sent attendance has closed it. | Chairman, invariant 6 |
| R14 | Results become visible at the announced minute for everyone at once, with no work done at that minute; lookups do not depend on the scoring or results services being up. | Chairman, IT cell, scenario 12 |
| R15 | A published result is never edited: a correction is a new numbered revision with a reason, and the candidates and departments it changed are told. | Chairman, invariant 7, scenario 14 |
| R16 | Every candidate is told on at least one channel and never twice on the same one, within the SMS vendor's limit. | IT cell, invariant 9, scenario 13 |
| R17 | Departments receive signed messages and can catch up after being down. | Recruiting departments, scenario 14 |
| R18 | Nobody sees another candidate's details, photo or sheet. | Invariant 10 |
| R19 | Time can be told: each exam cycle has its own clock, so deadlines and the publication minute can be tested without waiting and without disturbing other cycles. | Architecture |
| R20 | Everything can be traced from one id; every read model can be rebuilt from history. | Architecture, scenario 18 |

## 2. Conflicts and open questions, and what we decided

| Issue | Decision |
|---|---|
| **9 lakh notifications in 30 minutes, but SMS takes 100/s** (1.8 lakh in 30 minutes; 9 lakh takes 2.5 hours). | Each notification gets a planned channel: SMS for as many as the vendor can carry within the window (at 95/s, see below), WhatsApp for the rest. WhatsApp costs more; it is used only where SMS cannot meet the deadline. |
| SMS drops about 2% **silently**. | We assume the vendor sends delivery receipts for delivered messages (asked the board). No receipt within a timeout = not reached: sent once on the other channel. |
| Rate limit edge effects. | Our limiter and the vendor count seconds on different clocks; at exactly 100/s the vendor refused 1 in 3,000. We run at 95/s (5% headroom). |
| A crash after the vendor accepted but before we recorded it. | The channel is claimed in the database before calling; an unknown outcome is never retried on that channel; the other channel is used. |
| "Allocate again gives the same result" vs "a centre cancels, move only its candidates". | Allocation = base run over **all** centres (cancelled ones included) + numbered amendments replayed in order. A rerun replays the same amendments; the input fingerprint includes them. |
| "By district preference, then application time" is ambiguous. | All first choices (by application time) before any second choices; accessibility candidates first. |
| All three districts full. | Any district with space (most free seats, then district code), flagged for the controller. If nobody can be seated, the run fails as a whole (no partial allocation). We have no map data, so "nearest" is not claimed. |
| Shift choice. | A hash of the candidate id picks a preferred shift, so early applicants do not all land in shift 1. |
| Scoring vs the review queue (scenario 8: "decide when it must"). | Scoring each sheet never waits. **Normalisation and publication wait** until no sheet is unread or in review: one missing sheet changes its shift's mean for everyone. The coordinator shows "blocked: N sheets in human review". |
| Population or sample standard deviation. | Population: every candidate is counted, not a sample. |
| A shift with SD 0. | Normalised mark = overall mean. |
| Rounding. | Raw marks are integer quarters; normalisation runs in Postgres numeric (decimal); rounded once, half away from zero, to 2 dp. |
| Ties after wrong answers and date of birth. | Candidate id. Unknown date of birth sorts after known ones. |
| Double bubble. | Counts as wrong (usual OMR practice). |
| "Never wrong" vs corrections. | A hard gate before publishing (final key, every announced sheet arrived, attendance complete); numbered revisions after. |
| QR "anyone can check" vs privacy. | The QR carries a signed card id and version; the check shows VALID/INVALID with initials, last four of the application number, centre and shift only. |
| Absent but a sheet exists. | Flagged, not scored; a late absence flags an already scored sheet and triggers a new normalisation. The latest record **as recorded at the centre** wins, not the latest to arrive. |
| How posts map to candidates (not stated). | Posts filled in merit order, departments in their published order. Reservation categories are out of scope. (Asked the board.) |
| Objection payment. | One payment per batch of objections (Rs 100 x questions); one refund per upheld question. |
| Callback and status query disagree. | A verified capture wins over "pending" or "failed"; nothing moves backwards. A capture on a second order for an already-paid applicant is refunded automatically. |

## 3. Architecture

```
                 Browser · hubs · gateway · departments · k6
                                   |
                          Caddy (HTTPS, role logins, web app)
       /results  /verify            |  /api/<service>/* (role logins)
          |         |               |
   public-read  allocation  registration  evaluation  results  notification  ops
   (read model)   |            |            |           |          |        (reports)
    own DB+Redis  |            |            |           |          |
          \_______|____________|____________|___________|__________|
                        each service: its own Postgres database + outbox/inbox
                                   |
                             RabbitMQ (events, job queues, retry and dead-letter queues)
                                   |
   workers: allocator, card-worker-bulk x2, card-worker-urgent, ingest, scorer x2, coordinator,
            results-events, results-publisher, public-read-projector, sms-sender x2, whatsapp-sender,
            sweeper, webhook-dispatcher, reconciler, *-events consumers
                                   |
         SeaweedFS (S3): photos, admit cards, sheet images      Redis: SMS rate, result cache
         simulators: gateway, scanning hub, SMS, WhatsApp, department endpoints
```

How one candidate travels (all through events and queues; one trace id throughout):

1. `POST registration /cycles/:id/applicants` writes the applicant and `applicant.registered` (outbox) in one
   transaction. Allocation, results and notification each keep their own copy from that event.
2. Pay: order, gateway, signed callback → `applicant.fee_settled` → allocation marks the candidate eligible.
3. Allocation run (job on `allocation.runs`) → seats → `allocation.completed`; card release → batches on
   `cards.generate.bulk` → PDFs in object storage, QR signed.
4. Hub upload → sheet by hash → `evaluation.ingest` → read or review or quarantine → `evaluation.score`.
5. Key published → re-scoring → coordinator normalises → `marks.normalised` → results builds the merit list.
6. Publication: gate → revision scheduled → `results.revision_scheduled` → public-read loads it before the minute →
   at the minute lookups answer; the publisher emits `results.revision_published` → notification queues SMS and
   WhatsApp and department webhooks.

## 4. Service and worker boundaries, with reasons

| Service | Owns | Workers | Why this boundary |
|---|---|---|---|
| registration | cycles and clocks, applicants, photos, payment orders, the money ledger, objection payments and refunds | reconciler, events | One ledger for all money: fees, objection charges, refunds. |
| allocation | centres, physical seats, allocation runs and amendments, admit cards | events, allocator, card-worker-bulk, card-worker-urgent | Seats and cards change together (a moved seat reissues the card). |
| evaluation | uploads, sheets, attendance, answer keys, scores, normalisation, objections | ingest, scorer, coordinator, events | Keys, scores and normalisation must agree; one place versions them. |
| results | merit lists, departments, numbered revisions, the publication gate and minute | events, publisher | The thing that must "never be wrong" sits alone behind its gate. |
| public-read | the read model for result lookups | projector | Must stay up when everything else is down (scenario 12); rebuildable. |
| notification | contacts, candidate notifications, deliveries, department messages | events, sms-sender, whatsapp-sender, sweeper, webhook-dispatcher | Vendor limits and fallbacks are one concern. |
| ops | nothing | none | Combines invariant checks and queue depths for people and the runner. |

Each service logs in to Postgres as its own user, which may connect only to its own database (`REVOKE CONNECT`):
"no service reads another's database" is enforced by Postgres. Services call each other's APIs only for bulk data
(paged), never their databases.

## 5. Decision records

**ADR-1 Broker: RabbitMQ (quorum queues).** Needed: per-message acknowledgement, delayed retry, dead-letter queues,
separate urgent and bulk lanes, small memory. Kafka keeps history but has none of the per-message features built in
and is heavier on an 8 GB machine. Cost of the choice: the broker keeps no history, so every service keeps its
outbox rows permanently and read models rebuild from service APIs.

**ADR-2 Outbox, inbox, crash-only workers.** State and the event announcing it are written in one transaction; a
relay publishes with confirms. Consumers record `(consumer, message id)` in the same transaction as their effect.
Workers exit on a lost broker connection and Docker restarts them; correctness comes from the inbox, not from
reconnection code.

**ADR-3 Retries.** 5 s, 30 s, 5 min (TTL queues), then the dead-letter queue and an error log; quorum queues
dead-letter anything that crashes its worker 10 times; `replay-dlq` sends messages back after a fix (used for real
when SeaweedFS ran out of volumes).

**ADR-4 The database refuses bad states.** Seats are rows (an assignment must reference a real seat with matching
flags); unique indexes for one open/paid order, one ledger line per (order, kind, item), one score per (sheet, key
version), one current card per candidate, one delivery per (notification, channel).

**ADR-5 Deterministic allocation with amendments.** See section 2. Verified by property tests (300 random worlds
each) and by comparing fingerprints at 9 lakh.

**ADR-6 Per-cycle clock.** Each cycle has an offset; registration announces changes (`cycle.clock_set`); results and
public-read follow the newest. Scenario runs create their own cycles, so moving time never disturbs the demo.

**ADR-7 Exact minute by comparison, not by loading.** public-read loads revisions before the minute; visibility is
`clock >= publish_at`; a "not published" answer is cached only until the minute.

**ADR-8 Signatures.** Admit card QR and department webhooks use Ed25519 (verifiers hold only the public key); the
gateway callback uses the gateway's HMAC, verified over the exact raw bytes in constant time.

**ADR-9 One image for all Node processes; Compose, not Kubernetes.** The brief requires one command on a bare
container runtime. Kubernetes would add a cluster and little correctness. The production path (managed Kubernetes,
autoscaling on queue depth) is in operations.md.

**ADR-10 Object storage: SeaweedFS.** MinIO stopped publishing community images in 2025; SeaweedFS is Apache-2.0 and
runs as one container with an S3 API.

**ADR-11 Event versions.** A shared reader per event type accepts every version it knows and reads newer ones
leniently; producers choose the version by setting. Additive fields never need a version bump.

## 6. Scenario status

Every scenario has an automated test that runs against the live containers, and runs through the scenario runner
(`docker compose run --rm scenario <n>`), which then checks all ten invariants.

| # | Scenario | Status | Evidence |
|---|---|---|---|
| 1 | Gateway timeout, callback twice, one an hour late | Pass | one capture, one ledger line, one event; plus lost callback, lying status query, forged signature, 20 simultaneous presses |
| 2 | Allocation for 9 lakh | Pass | 9,00,000 candidates: 65-73 s per run, identical hashes, no overfill, 11,539 accessibility needs met; 600 random worlds |
| 3 | Centre with ~900 cancels | Pass | 2,650 moved (busiest centre), nobody else disturbed, cards reissued, old QR invalid, each told once, rerun identical; 300 random worlds |
| 4 | Card worker killed halfway | Pass | 4,000 cards, a worker container SIGKILLed at 25%: cards = candidates = files, fingerprints match |
| 5 | Photo update jumps the queue | Pass | only that card v2, done before the bulk run, old QR invalid |
| 6 | Downloads during generation | Pass | 2,000 status checks during generation, p95 246 ms, no errors |
| 7 | Upload breaks, resumes; same batch twice | Pass | 600 sheets, not 1,200; second hub sends 0 bytes; marks checked by hand |
| 8 | 3,000 unreadable sheets | Pass (300 by default) | scoring continues; three reviewers never share a sheet; normalisation waits |
| 9 | 12,000 objections | Pass | 3,000 charges and exactly 6,000 refunds in our ledger and the gateway's, under doubled callbacks and refund timeouts |
| 10 | Revised key: 3 changed, 1 dropped | Pass | 9,000 sheets re-scored once, formula checked independently, question-by-question explanations |
| 11 | Scorer crash during re-scoring | Pass (50,000) | killed at 22,500; 50,000 scores, none twice |
| 12 | Results at the minute, scoring stopped | Pass | first result 58-68 ms after the minute; 3,000 lookups p95 under 80 ms with evaluation, scorers and results stopped |
| 13 | SMS 100/s, 2% dropped | Pass (3,000) | max 95/s, none refused, drops reached by WhatsApp, no duplicates; a sender killed mid-run |
| 14 | Corrected revision, department down | Pass | revision 2 with reason; PWD receives seq 1 then 2 after coming back; signatures valid; feed complete |
| 15 | Late, out-of-order attendance | Pass | absent flagged; older record ignored; late absence flags a scored sheet |
| 16 | Corrupt image | Pass | quarantined, alert event and log, nothing blocked |
| 17 | Event changes shape | Pass | v1 and v2 producers side by side, interleaved; all consumers read both; no dead letters |
| 18 | Merit list deleted and rebuilt | Pass | same SHA-256 fingerprint; read model rebuilt too |

Property-based (random) tests: allocation capacity/one seat/needs/determinism (invariants 2 and 3) and the
amendment, 300 worlds each; 200 sequences of several centre cancellations; 15 random sequences of hub upload actions
against the live API (invariant 4); scoring rules, 500 random sheets; messaging: duplicates, relay crash, retries, poison,
corrupt and a SIGKILLed worker.

## 7. Known bugs and limitations (honest list)

- **Scale in tests.** Allocation runs at the full 9 lakh. Card generation, re-scoring, SMS and objections run at
  reduced sizes by default (4,000 / 50,000 / 3,000 / 12,000) because a laptop cannot hold 9 lakh PDFs (about 6 GB)
  and 9 lakh SMS at 100/s take 2.5 hours. Rates are measured and extrapolated in operations.md.
- **Optical mark recognition is simulated.** Our "scan" is a small binary file carrying the bubbles and a CRC; the
  upload, hashing, review, quarantine and scoring around it are real.
- **Logins** are per-role HTTP basic auth at the entry point with published demo passwords. A production system
  would use the board's identity provider and per-user accounts.
- **Screens are plain.** Candidates apply, add a photo, pay (the gateway simulator plays the hosted checkout), file
  and pay objections and see decisions; experts review sheets. They are functional pages, not a designed product.
- **Card queue position** is counted from public-read's own card table at request time (fine at tens of thousands;
  at 9 lakh it would be precomputed per batch).
- **Late joiners.** A consumer queue created after an event was published misses it; read models rebuild through
  service APIs, but there is no generic outbox replay to a new consumer yet.
- **Physical events keep real time.** A sheet's arrival at a hub and webhook signature timestamps use the wall clock
  (a receiver checks signatures against its own clock); every deadline and business timestamp follows the exam's.
- **Replaying a run exactly** needs a fresh database as well as SEED and RUN_ID, because data from earlier runs stays.
- **Late registration events.** A date of birth that arrives after a revision is written does not change that
  revision; that candidate cannot look the result up until a correction is published.
- **Bulk test candidates have no phone.** Invariant 9 fails for a registered applicant who cannot be reached, and
  for any published revision with candidates never queued; ids made only by the data generators (never registered)
  are counted and labelled as such, not treated as people.
- **OpenAPI response bodies** are mostly generic objects; request bodies are generated from the validating schemas.
- **Result day capacity.** One 2-vCPU machine sustains about 250 lookups/s, below the brief's average of ~560/s.
- **Simulator state** (gateway orders, vendor stats) is in memory; restarting the simulators forgets it.
- **Reservation categories** are not modelled: the brief never mentions them, and merit is by normalised marks only.
- **Fee waivers** (the brief says only "a full waiver for eligible applicants") are claims until staff approve them on
  the Admin page; the board's eligibility rules are not encoded, so staff decide from what they see.
- **Objection deadline** (not stated in the brief): the provisional key closes objections 7 days after publication
  unless the publisher sets another time; it follows the exam's clock.
- **Expected centres** (not stated): a centre with seated candidates that never reports attendance blocks
  publication, using allocation's seat list.
- **Roles are coarse on purpose:** four logins (admin, expert, hub, department) instead of one per job. Finance and
  helpdesk staff use the admin login; a production system would use the board's identity provider and per-person
  accounts with finer permissions.

## 8. Where AI was used, and how its output was checked

The code, tests and documents were written with Claude (Anthropic) as a pair programmer, working in the repository
directed by the candidate. The checks:

- Every behaviour that matters has a test that runs against the real containers, and several were written to try
  to break the code rather than confirm it (killed workers, duplicate events with new ids, refund timeouts after the
  money moved, a forged QR).
- When a test failed, we first established whether the code or the test was wrong. Real bugs found this way: a
  foreign key created before its unique index, a merit-list race between two builders, SeaweedFS running out of
  volumes, a rate limiter crossing the vendor's second boundary, a simulator verifying signatures over re-parsed JSON,
  and Compose 2.40 failing to build one image from many services. Test bugs found the same way were fixed in the
  tests, not by loosening the code.
- Property tests were themselves checked: we measured how many random worlds were real allocations (85%) so the test
  was not passing on empty cases.
- A second AI tool (OpenAI Codex) reviewed the finished repository against the brief and attacked it with extra
  checks. It found real defects the 18 scenarios had not: results publishable on a provisional key, with uploads
  missing or a centre's attendance absent; a result without a date of birth readable by anyone; a second centre
  cancellation moving people into the first cancelled centre; a department login reading other departments;
  notifications dropped when the phone number was late. These are fixed, with tests in
  `tests/scenarios/invariants-regressions.test.ts`. The lesson: tests written by the author of the code mostly
  confirm what the author already thought of.
