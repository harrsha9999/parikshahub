# Testing the live site by hand

Live URL: **https://20-219-78-87.sslip.io**. Staff passwords are in the README, section "Demo logins" (they are never
shown on the website). Tick each step as you go. "Expect" says what you should see; if you see something else, note
the step number and the exact text on screen.

Demo exam: `demo-2027` (20,000 candidates, 40 departments, results published, revision 3).

| Candidate | Id | Date of birth | What they are |
|---|---|---|---|
| A | `f741f9ab-d0ed-4e3a-8c76-567793c06480` | 2001-08-17 | Selected, rank 576, department RDPR |
| B | `e3955349-a67e-45b6-b3af-6d4e7c907db6` | 2001-08-26 | Selected, rank 624, department UDD |
| C | `c748c1a3-e61f-4911-86e5-48de07df65ad` | 1994-01-01 | Not selected, rank 15203 |

**Steps that change live data are marked (writes).** They are safe, but you cannot undo them from the site.

---

## Part 1. As a candidate (no login)

| # | Do | Expect |
|---|---|---|
| 1 | Open the URL. | Masthead "ParikshaHub, Saptagiri State Recruitment Board". Exam "Combined Recruitment Examination 2027", fee Rs 500, 3 shifts, 26 and 27 December 2026. |
| 2 | Read "Latest updates" on Home. | Newest first: Result corrected (revision 3), Result corrected (revision 2), Final answer key (version 2), Result published (20,000 candidates), Provisional answer key, Admit cards released (20,000 of 20,000), Applications opened. |
| 3 | **Result**: enter A's id and date of birth, press Check. | Rank 576, normalised marks 19.06, raw 19.00, wrong answers 84, Selected for RDPR, "Your result revision 3". Under "Why your result changed": revision 3, "posts now filled across all 40 departments", rank 576 before and after. A notices table lists revisions 1, 2 and 3. |
| 4 | Result: A's id with date of birth **2001-08-18** (wrong). | A "no result" style message. It must not say the id exists. |
| 5 | Result: C's id and date of birth. | Rank 15203, Selected for: none shown. |
| 6 | **Admit card**: A's id and date of birth. | "Admit card version 3, ready". Date 27 December 2026, Shift 3 10:00-12:30, Report by 09:00 (gate closes 09:30), Exam Centre 14 (District D04), Seat 81. Note: "Earlier versions are no longer valid: v1 (photo added); v2 (exam schedule published; new card layout)". |
| 7 | Press **Download admit card (PDF)**. | A PDF opens: candidate photo, centre, shift, seat and a QR code. |
| 8 | **Verify a card**: scan the PDF's QR with a phone, or open the card's verify link (the Admit card page's PDF carries it) directly in the browser. | `valid: true`, "this is the current admit card", version 3, initials "D. K.", application number ending "F9AB", Exam Centre 14, shift 3. **No full name, no date of birth.** |
| 9 | In the verify link, change one character in the **middle** of the long text and open it. | `valid: false`, "this QR code was not issued by the board (signature check failed)". |
| 10 | **Answer key**: open the page. | "Version 1: provisional" and "Version 2: final (in use)". Pick Shift 1, 2, 3: each shows 150 answers. Version 2 says "0 changed since the provisional key". |
| 11 | **Objections** page. | The current key is final, so: "The final (revised) answer key is published; objections are closed." Then a sign-in box asking for applicant id and date of birth. |
| 12 | **Apply** (writes): fill the form with a made-up person, mobile starting 6 to 9 and 10 digits, three different districts. Submit. | A screen showing **Applicant id**: copy it. Fee status "fee due". |
| 13 | On that screen, choose a small JPEG or PNG (under 400 KB) as the photo. | "Photo saved." Photo row shows "uploaded (version 1)". |
| 14 | Press **Pay**, then **Pay Rs 500** at the simulated gateway. | Badge changes to "fee paid" within a few seconds. Exam fee shows "paid Rs 500". |
| 15 | Press **Sign out**, choose "My application", sign in with the id and date of birth. | Same details come back (works from any browser). |
| 16 | **Apply** again (writes) with the waiver box ticked. | Fee status stays "fee due", with a note "You claimed a fee waiver. The board is checking your eligibility". (You approve it in Part 2.) |

## Part 2. As staff (you type the passwords)

Open each page. The page shows its own "Staff sign-in" form with the user name filled in. **No pop-up from the browser
itself should appear.** Use the password for that role from the README.

| # | Page and login | Do | Expect |
|---|---|---|---|
| 17 | **Operations console**, admin | Sign in. | Tiles and an "Invariants" table: **every row OK, 13 rows**, covering registration, allocation, evaluation, results, notification and "all". Queues table lists the queues with Waiting, Being handled and Workers (workers at 1 or more for each consumer queue). Dead-lettered should be 0. |
| 18 | Operations console | Type `demo-2027` in "A cycle's publication state", press Show. | The exam's publication state: revisions 1, 2 and 3 listed, revision 3 the live one. |
| 19 | **Admin**, admin | Sign in. Change the tagline under Site settings, Save. | "Saved". The masthead under the platform name shows the new tagline within a moment. Change it back and save. |
| 20 | Admin | Under "Announcements", add a title and body, Publish. | It appears on Home under Latest updates with a "notice" badge. Then remove it from Admin and confirm it leaves Home. |
| 21 | Admin | Under "Fee-waiver claims for demo-2027", find the claim from step 16. | Listed with application number, name and date of birth. Press **Approve**. "1 claim(s) approved." The open count goes down. |
| 22 | Apply page, "My application" as the waiver person | Reload. | Fee shows waived (no Pay button). |
| 23 | **Sheet review**, expert | Sign in, exam `demo-2027`, "Take the next sheet". | Either a sheet with the reason, candidate and 150 marks to correct, or "No sheets are waiting for review in this exam" (expected on the demo exam: it has none). |
| 24 | **Admin** page, signed in with the **expert** login (sign out first) | Try to open Admin. | The page refuses it: an expert cannot change site settings (roles are separate). |

## Part 3. Departments and APIs

Use a terminal. Replace `PASSWORD` with the department password from the README.

```bash
curl -s -u department:PASSWORD "https://20-219-78-87.sslip.io/api/notification/departments/PWD/feed?cycleId=demo-2027" | head -c 400
```
**Expect:** JSON listing numbered messages for PWD (sequence numbers from 1 with no gaps).
```bash
curl -s -o /dev/null -w "%{http_code}\n" -u department:PASSWORD "https://20-219-78-87.sslip.io/api/notification/departments/REV/feed?cycleId=demo-2027"
```
**Expect:** `403` (this login belongs to PWD only).
```bash
curl -s -o /dev/null -w "%{http_code}\n" "https://20-219-78-87.sslip.io/api/ops/invariants"
```
**Expect:** `401` (no login, no data).

## Part 4. Break it on purpose (needs your server key)

This is the part the brief cares most about. Open the Operations console in one window, a terminal in the other.
```bash
ssh -i ~/.ssh/parikshahub_key.pem azureuser@20.219.78.87
cd ~/parikshahub
```

**Test 1. Results survive the scoring services being down.**
```bash
sudo docker compose stop results evaluation scorer
```
Reload the **Result** page and look up A. **Expect:** the same result as step 3, still working. (Operations
console may now show those services unhealthy: that is correct.) Then **always** start them again:
```bash
sudo docker compose start results evaluation scorer
```

**Test 2. Admit card and QR checks survive allocation being down.**
```bash
sudo docker compose stop allocation
```
**Expect:** the Admit card page, the PDF download and the Verify link all still work. Then:
```bash
sudo docker compose start allocation
```

**Test 3. A worker is killed mid-job, nothing lost.**
```bash
sudo docker compose run --rm scenario 11 --seed 42
```
**Expect (about 1 minute):** a line "PASS 11 Scoring worker crashes halfway through re-scoring", then the invariants
block with every line PASS and "ALL PASSED".

**Test 4. More copies of a worker.**
```bash
sudo docker compose up -d --scale scorer=3
sudo docker compose ps scorer
```
**Expect:** three `scorer` containers running. Put it back with `--scale scorer=1`.

**Test 5. All 18 scenarios (about 40 minutes).**
```bash
sudo docker compose run --rm scenario all --seed 42
```
**Expect:** 18 lines PASS, then the invariants block, then "ALL PASSED". Run it in `tmux` or leave the ssh window open.

## Part 5. Do not do these on live

- **Do not** move the exam clock on `demo-2027` (`/clock`). It would shift the demo's own time and its publication
  state. Clock tests run on their own throwaway exams inside the scenario runner.
- **Do not** leave a service stopped. Always run the matching `start` command.
- Objections cannot be filed on `demo-2027` (its key is final). To see objections working, run scenario 9 on the
  server (`scenario 9`, about 4 minutes), or test it locally where a provisional key is easy to create.

## What counts as a pass

- Parts 1 to 3: every "Expect" matches.
- Part 4: results, admit cards and QR checks keep working while services are down, scenario 11 and `all` end in
  "ALL PASSED".
- The Operations console shows 13 of 13 invariant rows OK at the start and the end.

If anything does not match, send me the step number and what you saw instead.
