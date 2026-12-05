# Live test log: https://20-219-78-87.sslip.io

Tested 6 December 2026. Each test says what to do, what should happen, and what happened. Repeat any of them by hand.

## Browser tests (repeat these yourself)

| # | Steps | Expected | Result |
|---|---|---|---|
| B1 | Open the site. Click **Check your result**. Cycle `demo-2027`, candidate `f741f9ab-d0ed-4e3a-8c76-567793c06480`, date of birth `17/08/2001`, click **Check** | Rank 576, normalised 19.06, revision 2 | PASS |
| B2 | Same, date of birth `01/01/2001` | "No result for these details" | PASS |
| B3 | Click **Verify an admit card**. Paste `b55a0d11-fb00-4cb7-afed-4a407206c3fc.2.Qx3uZWse6MSXakEu8pC9gB-7BZNabbaKWpZ-tasQ5SZQZ1wrrG_lN8qviHJaSwbhvUgybYi4azz1aTH1Raj7AQ` (the current card, version 2), click **Verify** | VALID, Exam Centre 14, shift 3, initials only | PASS |
| B4 | Change the last 3 characters of that token, **Verify** | INVALID, signature check failed | PASS |
| B5 | Click **Operations console** | A login box; after `operator` / `ph-operator-demo`, 13 invariant checks | was FAIL (bug 1); **fixed**: login box shown |
| B6 | Lookup while the server is restarting | A clear error message | was FAIL: blank page (bug 2); **fixed** |
| B8 | Click **Your admit card**. Candidate `f741f9ab-d0ed-4e3a-8c76-567793c06480`, date of birth `17/08/2001`, **Show my card** | Version 2, ready, centre C014 shift 3 seat 81, **Download the PDF** | PASS (new page) |
| B9 | Same with date of birth `01/01/2001` | "No admit card for these details" | PASS |
| B10 | Click **Download the PDF** | PDF with name, application no, centre, shift, seat, photo, QR | PASS |
| B11 | **Verify an admit card** with the old version 1: `48bf1d24-5cdf-4c20-883d-c51f07d928d7.1.JcUVMOJON-xCTGmQ89AqOWqMenITgT6nx0NRLE9vwHYVoUdtzBWCHbpQ85twikmvCpsIMEAQM3LEYqQSLxAJAw` | INVALID, "replaced: photo updated" | PASS (invariant 8) |
| B7 | Click **Demo logins** | 7 roles and passwords | PASS |

## Access tests (command line)

| # | Test | Expected | Result |
|---|---|---|---|
| A1 | Each of the 7 logins on each staff area | Only its own area; others refused | PASS |
| A2 | `department` login on another department's feed (REV) | 403 | PASS |
| A3 | Read-only `helpdesk` tries to publish results | 401 | PASS |
| A4 | Forged payment gateway callback | 401 | PASS |
| A5 | Admit card PDF for helpdesk | a real PDF | PASS |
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
