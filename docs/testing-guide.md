# How to test ParikshaHub by hand

A walk through the platform in about 30 minutes, for a reviewer or for the author. Every step says what to do and what
you should see. The same steps work on the **local** system (`http://localhost:8080`) and on the **live** one
(`https://20-219-78-87.sslip.io`). Staff logins are in the README (they are never shown on the website).

Demo exam: `demo-2027`, 20,000 candidates, 40 departments, results published.

| | Local | Live |
|---|---|---|
| Selected candidate (rank 576, RDPR) | `fa81912f-7640-408e-bb9c-2e6f7daccbab`, born 2001-08-17 | `f741f9ab-d0ed-4e3a-8c76-567793c06480`, born 2001-08-17 |
| Another selected candidate (rank 624, UDD) | `da9233f5-ad80-4efc-a48d-22055b8bc708`, born 2001-08-26 | `e3955349-a67e-45b6-b3af-6d4e7c907db6`, born 2001-08-26 |
| Not selected (rank 15203) | `3a9cb268-c023-4ff2-8048-0940c5763d3d`, born 1994-01-01 | `c748c1a3-e61f-4911-86e5-48de07df65ad`, born 1994-01-01 |

## 1. Start it (local only)

```bash
docker compose up -d --build
```
```bash
docker compose ps
```
Everything should be `Up` or `healthy` after a few minutes (the `seed` container exits when it finishes: that is
normal). Open http://localhost:8080.

## 2. Candidate journey (no login)

1. **Home**: board name, exams, notices. Pick the exam in the top-right box.
2. **Result**: enter a selected candidate's id and date of birth. You see rank, normalised marks, the department
   selected for, and the revision number. A wrong date of birth shows "no result" (it never says the id exists).
3. **Admit card**: same id and date of birth. You see centre, shift, seat, reporting time and a PDF download. Open the
   PDF: photo, centre, shift, QR code.
4. **Verify a card**: scan or paste the QR link. A current card says VALID with initials only.
5. **Answer key**: the published keys for the exam, with what changed between versions.
6. **Apply** (new application): fill the form, submit. You get an **applicant id: keep it**. Upload a photo (JPEG or
   PNG). Press **Pay**, then **Pay Rs ...** at the simulated gateway: the badge turns to "fee paid" after the gateway's
   signed callback. Press Pay twice quickly: still one payment.
7. **Apply with a fee-waiver claim** ticked: the fee stays due ("the board is checking your eligibility") until staff
   decide it on the Admin page.
8. **Objections** (needs an exam whose current key is provisional and not past its deadline): sign in with your
   applicant id and date of birth, file questions, pay Rs 100 each, and watch the decisions appear.

## 3. Staff journey (sign in on the page; passwords are in the README)

- **Admin**: change the platform/board name or tagline (the masthead changes at once), create an exam, edit its
  schedule, publish a notice (it appears on Home), approve or reject fee-waiver claims.
- **Sheet review** (expert login): "Take the next sheet" gives the oldest unreadable sheet, with the reason, the
  candidate and 150 marks. Correct a mark, submit. Nobody else is given that sheet while your claim lasts.
- **Operations console** (admin login): 13 invariant checks across all services (all should say OK), queue depths,
  dead letters, and one exam's publication state (type `demo-2027`).

## 4. Break it on purpose (this is what the brief asks for)

Run each in a terminal and watch the **Operations console**. Every one should end with the invariants still OK.

**Kill a worker during admit-card generation (scenario 4):**
```bash
docker compose run --rm scenario 4 --seed 42
```
**Crash a scoring worker halfway through re-scoring (scenario 11):**
```bash
docker compose run --rm scenario 11 --seed 42
```
**Stop services and keep looking up results (scenario 12):**
```bash
docker compose stop results evaluation scorer
```
Reload the Result page: lookups still work. Then:
```bash
docker compose start results evaluation scorer
```
**Stop allocation and keep checking cards and QR codes:**
```bash
docker compose stop allocation
```
Admit card page, PDF download and Verify still work (they come from the card read model). Start it again with
`docker compose start allocation`.

**Run more copies of a worker:**
```bash
docker compose up -d --scale card-worker-bulk=4 --scale scorer=4
```

**Move time without waiting** (publication minute, deadlines): `POST /api/registration/cycles/<exam>/clock` with
`{"advanceMs": 3600000}` (admin login). The exam clock-test shows review claims expiring, SMS falling back to
WhatsApp, and objections closing this way.

## 5. The automated checks

```bash
docker compose run --rm tests
```
```bash
docker compose run --rm scenario all --seed 42
```
```bash
docker compose run --rm load
```
- `tests`: 37 unit, property-based and integration tests.
- `scenario all`: the brief's 18 scenarios, then all invariants; exit code 0 only if everything passes (about 40
  minutes). Pass `SEED` and `RUN_ID` (printed at the start) to replay.
- `load`: k6 lookups, stepping 100 to 2,000 a second.

## 6. Trace one thing across services

Every request, job and event carries one trace id (header `x-trace-id`). Take it from any response, then:
```bash
docker compose logs | grep <traceId>
```

## 7. What is simulated, and what is not

Simulated: the payment gateway (hosted checkout), the SMS and WhatsApp vendors, the scanning hubs and OMR reading, the
department endpoints. Real: everything the platform does around them. Known limits are listed in
`docs/solution.md`, section 7.
