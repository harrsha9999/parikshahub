# Live test log: https://20-219-78-87.sslip.io

Tested 6 December 2026. Each test says what to do, what should happen, and what happened. Repeat any of them by hand.

## Browser tests (repeat these yourself)

| # | Steps | Expected | Result |
|---|---|---|---|
| B1 | Open the site. Click **Check your result**. Cycle `demo-2027`, candidate `f741f9ab-d0ed-4e3a-8c76-567793c06480`, date of birth `17/08/2001`, click **Check** | Rank 576, normalised 19.06, revision 2 | PASS |
| B2 | Same, date of birth `01/01/2001` | "No result for these details" | PASS |
| B3 | Click **Verify an admit card**. Paste `b55a0d11-fb00-4cb7-afed-4a407206c3fc.2.Qx3uZWse6MSXakEu8pC9gB-7BZNabbaKWpZ-tasQ5SZQZ1wrrG_lN8qviHJaSwbhvUgybYi4azz1aTH1Raj7AQ` (the current card, version 2), click **Verify** | VALID, Exam Centre 14, shift 3, initials only | PASS |
| B4 | Change the last 3 characters of that token, **Verify** | INVALID, signature check failed | PASS |
| B5 | Click **Operations console** | A sign-in box; after `admin` / `ph-admin-demo`, the invariant checks | was FAIL (bug 1); **fixed**: login box shown |
| B6 | Lookup while the server is restarting | A clear error message | was FAIL: blank page (bug 2); **fixed** |
| B8 | Click **Your admit card**. Candidate `f741f9ab-d0ed-4e3a-8c76-567793c06480`, date of birth `17/08/2001`, **Show my card** | Version 2, ready, centre C014 shift 3 seat 81, **Download the PDF** | PASS (new page) |
| B9 | Same with date of birth `01/01/2001` | "No admit card for these details" | PASS |
| B10 | Click **Download the PDF** | PDF with name, application no, centre, shift, seat, photo, QR | PASS |
| B11 | **Verify an admit card** with the old version 1: `48bf1d24-5cdf-4c20-883d-c51f07d928d7.1.JcUVMOJON-xCTGmQ89AqOWqMenITgT6nx0NRLE9vwHYVoUdtzBWCHbpQ85twikmvCpsIMEAQM3LEYqQSLxAJAw` | INVALID, "replaced: photo updated" | PASS (invariant 8) |
| B7 | Website shows no passwords anywhere (the demo logins page was removed; they are in the README) | none shown | PASS |

## Access tests (command line)

| # | Test | Expected | Result |
|---|---|---|---|
| A1 | Each of the 4 logins (admin, expert, hub, department) on each staff area | Only its own area; others refused; old logins refused | PASS |
| A2 | `department` login on another department's feed (REV) | 403 | PASS |
| A3 | `expert` tries to publish results (the board's decision) | 401 | PASS |
| A4 | Forged payment gateway callback | 401 | PASS |
| A5 | Admit card PDF for admin | a real PDF | PASS |
| A6 | A candidate downloads their own admit card, no staff login | allowed with id + date of birth | was FAIL (bug 4); **fixed** |
| A8 | Card status or PDF with a wrong or missing date of birth | 404 | PASS |
| A7 | Every response carries `x-trace-id` | yes | PASS |

## Bugs found

1. **Operations console cannot log in.** Browsers only ask for a password when you open a protected address
   directly, not when a page loads data in the background.
2. **Result page shows nothing on a server error** (for example 502 during a restart).
3. **Running the tests with `--build` on the live server restarts every service**, taking lookups down for about a
   minute. Run `docker compose run --rm scenario …` on the server without `--build`.
4. **Candidates cannot see or download their own admit card** without a staff login (the brief expects candidates
   to download theirs and see where it is). **Fixed**: the "Your admit card" page.
5. **Demo admit cards had no photo.** **Fixed**: the seed uploads one per registered candidate; the live demo's 200
   were uploaded and their cards regenerated as version 2.
6. **Browsers kept the old app after a deploy.** **Fixed**: the page is served with `Cache-Control: no-cache`.

Bugs 1 and 2 are fixed in the code and deployed.
Bug 3 is an operating rule: on the live server, run the scenario runner without `--build`.

## The 18 scenarios on the live server

Running: `sudo docker compose run --rm scenario all --seed 42`. Results below when finished.

## Database checks (DBeaver)

DBeaver has a connection **ParikshaHub (local)**: localhost:55432, user `admin`, one database per service. Open
`docs/sql-checks.sql` in DBeaver's SQL editor, pick the database named above each block, and run each query. Every
query marked VIOLATIONS must return no rows. On 6 December all 21 returned none locally.

## Extra cases (beyond the 18 scenarios)

| # | Case | Expected | How to run |
|---|---|---|---|
| E1 | Malformed requests to every endpoint (bad ids, empty and broken JSON) | 4xx with a reason, never 500 | `python3 scripts/probe-bad-input.py [base URL]`. Found 37 answering 500; fixed |
| E2 | Two publications requested at the same moment | one revision; the other refused (409) | regression test |
| E3 | Results on a provisional key, with an announced sheet missing, or a centre with no attendance | refused by the gate | regression test |
| E4 | Second centre cancellation | nobody moved into the first cancelled centre | property test, 200 random sequences |
| E5 | Hub uploads in random order, repeated, damaged | no sheet lost or stored twice; each scored once | regression test, 15 random sequences |
| E6 | Department login reads another department's feed | 403 | regression test; live test A2 |
| E7 | Phone number arrives after the result news | news kept and sent when it arrives | regression test |
| E8 | Expired review claim | refused | regression test |

## 6 December 2026, afternoon: the remaining brief requirements (commits 69930e2 to 07cf7db)

| Check | Local | Live |
|---|---|---|
| All 18 scenarios, seed 42 | pass (14, 16, 18 after the runner gave each scenario its own run id) | pass (same) |
| Invariants, all services | 13/13 | 13/13 |
| Card read model with allocation and every card worker stopped | pass | pass (106,084 cards loaded) |
| Exam clock: claim expiry, WhatsApp fallback, webhook give-up, no waiting | pass (14 s) | pass |
| Candidate screens through the gateway (apply, photo, fee, objections, decisions, sheet review) | pass; also clicked through in the browser | pass; pages checked in the browser |
| Bad-input probe | 0 server errors | 0 server errors |
| 40 departments | revision 2 (935 assignments changed) | revision 3 (935 changed) |

Found and fixed on the way: a sheet read while a key was being published could be left unscored (shared per-exam lock);
invariant 1 counted objection payments as exam fees; the live demo's first publication (made by an older build) had
never queued news for its 19,800 generated candidates. The stricter invariant 9 caught that, and it was re-queued.
