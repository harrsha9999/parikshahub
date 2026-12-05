# Live test log: https://20-219-78-87.sslip.io

Tested 6 December 2026. Each test says what to do, what should happen, and what happened. Repeat any of them by hand.

## Browser tests (repeat these yourself)

| # | Steps | Expected | Result |
|---|---|---|---|
| B1 | Open the site. Click **Check your result**. Cycle `demo-2027`, candidate `f741f9ab-d0ed-4e3a-8c76-567793c06480`, date of birth `17/08/2001`, click **Check** | Rank 576, normalised 19.06, revision 2 | PASS |
| B2 | Same, date of birth `01/01/2001` | "No result for these details" | PASS |
| B3 | Click **Verify an admit card**. Paste `48bf1d24-5cdf-4c20-883d-c51f07d928d7.1.JcUVMOJON-xCTGmQ89AqOWqMenITgT6nx0NRLE9vwHYVoUdtzBWCHbpQ85twikmvCpsIMEAQM3LEYqQSLxAJAw`, click **Verify** | VALID, Exam Centre 14, shift 3, initials only | PASS |
| B4 | Change the last 3 characters of that token, **Verify** | INVALID, signature check failed | PASS |
| B5 | Click **Operations console** | A way to log in, then 13 invariant checks | **FAIL: no login box** (bug 1) |
| B6 | Lookup while the server is restarting | A clear error message | **FAIL: blank page** (bug 2) |
| B7 | Click **Demo logins** | 7 roles and passwords | PASS |

## Access tests (command line)

| # | Test | Expected | Result |
|---|---|---|---|
| A1 | Each of the 7 logins on each staff area | Only its own area; others refused | PASS |
| A2 | `department` login on another department's feed (REV) | 403 | PASS |
| A3 | Read-only `helpdesk` tries to publish results | 401 | PASS |
| A4 | Forged payment gateway callback | 401 | PASS |
| A5 | Admit card PDF for helpdesk | a real PDF | PASS |
| A6 | A candidate downloads their own admit card, no staff login | allowed with id + date of birth | **FAIL** (bug 4) |
| A7 | Every response carries `x-trace-id` | yes | PASS |

## Bugs found

1. **Operations console cannot log in.** Browsers only ask for a password when you open a protected address
   directly, not when a page loads data in the background.
2. **Result page shows nothing on a server error** (for example 502 during a restart).
3. **Running the tests with `--build` on the live server restarts every service**, taking lookups down for about a
   minute. Run `docker compose run --rm scenario …` on the server without `--build`.
4. **Candidates cannot see or download their own admit card** without a staff login (the brief expects candidates
   to download theirs and see where it is).

## The 18 scenarios on the live server

Running: `sudo docker compose run --rm scenario all --seed 42`. Results below when finished.
