# Events and queues

Every message travels in one envelope (`packages/messaging/src/envelope.ts`), validated when created and when read:

```json
{
  "id": "uuid (dedup key for the consumer inbox)",
  "type": "domain.event_name",
  "version": 1,
  "occurredAt": "ISO time from the cycle's clock",
  "traceId": "one id for the whole chain of work",
  "causationId": "id of the message that caused this one, or null",
  "cycleId": "exam cycle",
  "aggregateId": "what it is about",
  "aggregateVersion": 0,
  "data": {}
}
```

**Delivery guarantees.** Producers write the event into their outbox in the same transaction as the change; a relay
publishes with publisher confirms and marks rows sent (at least once). Consumers record `(consumer, message id)` in
their inbox in the same transaction as their effect (exactly-once effect). Order is not guaranteed across retries:
consumers that care compare `aggregateVersion` or a source timestamp and ignore stale messages.

**Retry rule, every consumer queue.** Failure: wait 5 s, 30 s, 5 min (TTL queues `<queue>.retry.<ms>ms`), then the
dead-letter queue `<queue>.dlq` with an error log. A message the handler marks permanent (bad data) or that cannot be
parsed goes to the DLQ at once. A message that crashes its worker 10 times is dead-lettered by RabbitMQ
(`x-delivery-limit`). Replay after a fix: `docker compose exec <service> node packages/messaging/dist/replay-dlq.js <queue>`.

Exchange: `ph.events` (topic; routing key = event type). Jobs go straight to a queue through the default exchange.

## Events

| Event | v | Producer | Consumers | Data |
|---|---|---|---|---|
| `applicant.registered` | 1, 2 | registration | allocation, results, notification | v1 flat: applicantId, applicationNo, fullName, phone, dateOfBirth, districtPrefs[3], needsGroundFloor, needsScribe, appliedAt. v2 grouped: name{full}, contact{phone}, preferences{districts}, accessibility{groundFloor,scribe}. Read through `readApplicantRegistered` (packages/contracts). |
| `applicant.fee_settled` | 1 | registration | allocation | applicantId, how (paid/waived), orderId, amountPaise |
| `applicant.photo_updated` | 1 | registration | allocation (reissues the card, urgent) | applicantId, photoVersion, photoKey, sha256 |
| `site.settings_changed` | 1 | registration | allocation (board name on admit cards) | platformName, boardName, tagline, helpdesk, changedAt (newest wins) |
| `cycle.scheduled` | 1 | registration | allocation (printed on admit cards) | cycleId, scheduledAt (newest wins), examName, shifts[{shift, date, starts, ends}], reportingMinutesBefore, gateClosesMinutesBefore, instructions[], helpdesk |
| `cycle.clock_set` | 1 | registration | results, public-read, allocation, evaluation, notification (each keeps `cycle_clocks`) | cycleId, offsetMs, setAt (newest wins) |
| `allocation.completed` | 1 | allocation | (audit) | runId, active, inputHash, outputHash, stats |
| `admit_card.changed` | 1 | allocation | public-read (card status, PDF and QR read model) | cardId, cycleId, candidateId, version, status (queued/generated/superseded), priority, seq, centre, shift, seatNo, issuedAt, generatedAt, supersededAt, supersededReason, objectKey, verifyUrl, initials, applicationNoEnding, dateOfBirth. Upserts are ordered by status rank, so a late "queued" never undoes "generated". |
| `allocation.candidates_moved` | 1 | allocation | notification | cycleId, amendment, centreId, centreName, candidateIds[] |
| `sheet.quarantined` | 1 | evaluation | (alert; ops) | sheetId, sha256, hubId, problem |
| `marks.normalised` | 1 | evaluation | results (builds the merit list) | cycleId, keyVersion, normVersion, candidates, inputHash |
| `objection.batch_created` | 1 | evaluation | registration (payment owed) | batchId, candidateId, items, amountPaise |
| `objection.paid` | 1 | registration | evaluation (opens to experts) | batchId, orderId, amountPaise |
| `objection.upheld` | 1 | evaluation | registration (refund Rs 100, once) | itemId, batchId, candidateId, refundPaise |
| `results.revision_scheduled` | 1 | results | public-read (loads before the minute) | cycleId, revision, normVersion, keyVersion, publishAt, reason, hash, rows, changed |
| `results.revision_published` | 1 | results | notification (candidates, departments) | cycleId, revision, publishAt, reason, hash, changed, affectedDepartments[] |

## Job queues

| Queue | Producer | Worker (container) | Job | Prefetch |
|---|---|---|---|---|
| `allocation.runs` | allocation API | allocator | `{ runId }`: one run per transaction | 1 |
| `cards.generate.bulk` | allocation (release) | card-worker-bulk x2 | `{ cardIds[200] }` | 1 |
| `cards.generate.urgent` | allocation (reissue) | card-worker-urgent | `{ cardId }` | 5 |
| `evaluation.ingest` | evaluation (upload) | evaluation-ingest | `{ sheetId }` | 10 |
| `evaluation.score` | evaluation | scorer x2 | `{ keyVersion, sheetIds[<=500] }` | 2 |
| `notify.sms` | notification | sms-sender x2 (95/s shared in Redis) | `{ notificationIds[<=100] }` | 1 |
| `notify.whatsapp` | notification | whatsapp-sender | `{ notificationIds[<=100] }` | 1 |

Event consumer queues: `allocation.registration-events`, `results.inputs`, `public-read.projector`,
`notification.events`, `registration.evaluation-events`, `evaluation.registration-events`.

## Versioning rules

- Adding an optional field needs no new version (e.g. `phone` was added to `applicant.registered` v1).
- Changing a shape needs a new version. Producers choose which version to write; every consumer reads all known
  versions through one shared reader and reads unknown newer ones leniently, dead-lettering only what it cannot read.
- Scenario 17 runs `registration` (v1) and `registration-v2` side by side.

## How a department verifies a notification

Each department message is a POST to the department's webhook with:

| Header | Meaning |
|---|---|
| `x-ph-timestamp` | milliseconds since epoch when it was sent |
| `x-ph-signature` | Ed25519 signature (base64url) of `<timestamp>.<raw body>` |
| `x-ph-seq` | this department's message number, gap-free from 1 |
| `x-ph-department` | the department code |

To verify: fetch the board's public key once from `GET /departments/public-key` (PEM). For each message, take the
exact bytes of the body (before parsing), check the signature over `timestamp + "." + body`, refuse timestamps older
than a few minutes (replays), and keep the highest `seq` seen. A gap in `seq` means a message was missed: fetch it
from the feed `GET /api/notification/departments/<code>/feed?cycleId=<cycle>&after=<last seq>` (department login).
Webhooks are retried with back-off for 48 hours; the feed always has every message. The department simulator
(`simulators/src/messaging-vendors.ts`) implements exactly this check.

Body:

```json
{
  "seq": 2, "cycleId": "demo-2027", "department": "PWD", "revision": 2, "type": "selections.published",
  "reason": "Shift 1 normalisation corrected: 5 absent candidates removed",
  "selections": [{ "rank": 121, "candidateId": "uuid", "applicationNo": "PH-…", "normalised": 87.12 }]
}
```
