# ParikshaHub

The platform that takes a state recruitment exam (about 9 lakh applicants, 450 centres, 3 shifts) from application
to final selection: fees, centre allocation, admit cards, answer sheet scanning, scoring, answer key objections,
normalisation, result publication and notifications. It is built so that ten invariants hold when parts of it crash,
repeat, arrive late or arrive out of order, and every one of the brief's 18 scenarios has an automated test that
runs against the live system.

| | |
|---|---|
| Live | **https://20-219-78-87.sslip.io** (web app; staff APIs need a role login, below) |
| Video (3 min) | VIDEO_LINK |
| Manual test guide | [docs/testing-guide.md](docs/testing-guide.md) |
| Documents | [solution](docs/solution.md) · [OpenAPI](docs/openapi.yaml) · [events and queues](docs/events.md) · [operations](docs/operations.md) · [requirements checklist](docs/checklist.md) |

## Run it (one command)

Needs only a container runtime (Docker with Compose v2).

```bash
git clone https://github.com/harrsha9999/parikshahub.git
cd parikshahub
docker compose up -d --build
```

This starts everything: 6 services and their workers, Postgres, RabbitMQ, Redis, SeaweedFS (S3), the simulators
(payment gateway, scanning hub, SMS, WhatsApp, department endpoints), Caddy, and a one-shot `seed` that creates the
demo cycle `demo-2027` (20,000 candidates, allocation, admit cards, scored exam, 40 departments, results published).
First build: a few minutes. Then open **http://localhost:8080**.

```bash
docker compose ps
```
```bash
docker compose logs seed
```
The seed prints a few demo candidate ids and dates of birth to try on the result page.

## Tests, the scenario runner and the load test

```bash
docker compose run --rm tests
```
Every automated test (unit, property-based, integration, and all scenarios) inside Docker against the running stack.

```bash
docker compose run --rm scenario list
```
```bash
docker compose run --rm scenario 4 --seed 42
```
```bash
docker compose run --rm scenario all
```
The scenario runner runs any scenario end to end against the running system (injecting its faults: killed worker
containers, duplicate and late callbacks, broken uploads, dropped SMS, a department endpoint down, ...), then checks
all ten invariants across every service and prints a pass/fail table. Exit code 0 only if everything passed.
Against the live deployment, run the same command on the server.

```bash
docker compose run --rm load
```
Load test of result lookups (k6), stepping 100 → 2,000 lookups/s; numbers in `load/results/summary.txt` and in
[operations.md](docs/operations.md).

## Scale a worker, kill a component

```bash
docker compose up -d --scale card-worker-bulk=4 --scale scorer=4
```
```bash
docker compose kill scorer
```
```bash
docker compose stop results evaluation
```
```bash
docker compose start results evaluation
```
Every worker kind is its own service: allocator, card-worker-bulk, card-worker-urgent, evaluation-ingest, scorer,
evaluation-coordinator, results-events, results-publisher, public-read-projector, notification-events, sms-sender,
whatsapp-sender, notification-sweeper, webhook-dispatcher, registration-reconciler and the `*-events` consumers.
Watch queues in the operations console or RabbitMQ (http://localhost:15672, `parikshahub` / `local-rabbit-pw`).

Replay dead-lettered messages after fixing their cause:
```bash
docker compose exec allocation node packages/messaging/dist/replay-dlq.js cards.generate.bulk
```

Trace one request or event across services:
```bash
docker compose logs | grep <traceId>
```

## Demo logins

Four staff roles, one per group of people in the brief. Staff sign in on the **Admin**, **Sheet review** and **Operations console**
pages (or send HTTP basic auth to the APIs). Demo credentials for generated data; they are listed here for
reviewers and never shown on the website.

| Role | Password | Who | Can use |
|---|---|---|---|
| `admin` | `ph-admin-demo` | the board's own staff (controller, finance, helpdesk) | everything: Admin page (site names, exams, schedules, announcements), operations console, allocation, admit cards, payments and refunds, publication, simulators' fault switches |
| `expert` | `ph-expert-demo` | subject experts | answer keys, objections, normalisation, reading unreadable sheets; can read results but not publish them |
| `hub` | `ph-hub-demo` | a scanning agency hub | sheet uploads only |
| `department` | `ph-department-demo` | a recruiting department (demo: Public Works, PWD) | its own selections feed only |

Candidates do not log in: they **apply** (with photo), **pay** at the gateway's checkout (simulated), file and pay
**objections**, and see their **admit card** and **result** with their id and date of birth; anyone can check an admit
card by its QR code. Experts read unreadable answer sheets on the **Sheet review** page. The public site reads only
public endpoints, so everything on it comes from the services' data.

To publish an exam's schedule (it is data, entered by staff) and re-issue its admit cards in the current layout:
```bash
node scenarios/publish-demo-schedule.mjs http://localhost:8080 demo-2027
```

## Where things are

```
services/registration   cycles, clocks, applicants, photos, payments, ledger, objection payments and refunds
services/allocation     centres, seats, allocation runs and amendments, admit cards (PDF, signed QR)
services/evaluation     uploads, sheets, attendance, answer keys, scoring, review, normalisation, objections
services/results        merit lists, departments, numbered revisions, the publication gate and minute
services/public-read    read model for result lookups (own database + Redis)
services/notification   SMS, WhatsApp, fallbacks, signed department webhooks and feed
services/ops            all ten invariants in one report; queue depths
packages/messaging      envelope, outbox, inbox, retries, dead-letter queues, trace ids, migrations
packages/contracts      the simulated sheet format; versioned event readers
packages/clock          the injectable clock;  packages/storage  S3 helper
simulators              gateway, scanning hub, SMS, WhatsApp, departments, each with fault switches
apps/web                React + Vite: apply/pay, objections, admit card, results, QR check; sheet review, admin, operations
tests/scenarios         one test file per scenario group;  scenarios/run.mjs  the runner
load                    k6 load test;  infra  Postgres init, Caddy, SeaweedFS keys;  docs  the documents
```
