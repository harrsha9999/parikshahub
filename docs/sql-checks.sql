-- ParikshaHub: invariant checks to run in DBeaver (connection "ParikshaHub (local)").
-- Each block names the database to run it in (double-click that database first, then Ctrl/Cmd+Enter on a query).
-- Every "VIOLATIONS" query must return NO ROWS. The "LOOK" queries show what happened, for you to inspect.

---------------------------------------------------------------------------------------------------------------------
-- DATABASE: registration
---------------------------------------------------------------------------------------------------------------------

-- Invariant 1 VIOLATIONS: an applicant charged the exam fee more than once (net of refunds).
select l.applicant_id,
       sum(case when l.kind = 'fee_charge' then l.amount_paise else 0 end) as charged,
       sum(case when l.kind = 'fee_refund' then l.amount_paise else 0 end) as refunded
  from ledger_entries l
 group by l.applicant_id
having sum(case when l.kind = 'fee_charge' then l.amount_paise else 0 end)
     - sum(case when l.kind = 'fee_refund' then l.amount_paise else 0 end) > 50000;

-- Invariant 1 VIOLATIONS: more than one paid fee order for one applicant.
select applicant_id, count(*) as paid_orders
  from payment_orders where purpose = 'exam_fee' and status = 'paid'
 group by applicant_id having count(*) > 1;

-- Invariant 1 VIOLATIONS: an upheld objection refunded more (or less) than exactly once.
select r.item_id, r.status, count(l.id) as refund_lines
  from objection_refunds r
  left join ledger_entries l on l.kind = 'objection_refund' and l.ref_item = r.item_id::text
 group by r.item_id, r.status
having (r.status = 'done' and count(l.id) <> 1) or (r.status = 'pending' and count(l.id) <> 0);

-- LOOK: the ledger of the most recent scenario-1 applicant (one order, one charge, whatever the gateway did).
select a.cycle_id, a.application_no, o.status as order_status, l.kind, l.amount_paise, l.created_at
  from applicants a join payment_orders o on o.applicant_id = a.id left join ledger_entries l on l.order_id = o.id
 where a.cycle_id like 's01-%' order by a.applied_at desc, l.created_at limit 20;

---------------------------------------------------------------------------------------------------------------------
-- DATABASE: allocation
---------------------------------------------------------------------------------------------------------------------

-- Invariant 2 VIOLATIONS: a centre and shift with more candidates than seats (active runs).
select a.centre_id, a.shift, count(*) as seated, max(c.capacity) as capacity
  from seat_assignments a join allocation_runs r on r.id = a.run_id and r.active join centres c on c.id = a.centre_id
 group by a.centre_id, a.shift having count(*) > max(c.capacity);

-- Invariant 2 VIOLATIONS: an accessibility need not met.
select candidate_id, centre_id, shift, seat_no from seat_assignments
 where (needs_ground_floor and not ground_floor) or (needs_scribe and not scribe_room) limit 50;

-- Invariant 3 VIOLATIONS: two runs of the same data (same input hash) that gave different results.
select cycle_id, input_hash, count(distinct output_hash) as different_results
  from allocation_runs where status = 'completed'
 group by cycle_id, input_hash having count(distinct output_hash) > 1;

-- Invariant 3 + scenario 3 VIOLATIONS: anyone seated in a cancelled centre in the active run.
select a.candidate_id, a.centre_id from seat_assignments a
  join allocation_runs r on r.id = a.run_id and r.active join centres c on c.id = a.centre_id
 where c.cancelled_at is not null limit 50;

-- Invariant 8 VIOLATIONS: a candidate with more than one current (not superseded) admit card.
select candidate_id, count(*) from admit_cards where status <> 'superseded' group by candidate_id having count(*) > 1;

-- Invariant 8 VIOLATIONS: a generated card built from an older photo than the candidate's latest.
select k.candidate_id, k.version, k.photo_version as card_photo, c.photo_version as latest_photo
  from admit_cards k join candidates c on c.id = k.candidate_id
 where k.status = 'generated' and k.photo_version <> c.photo_version limit 50;

-- LOOK: one candidate's card history (version 1 replaced, version 2 current).
select version, status, priority, centre_id, shift, seat_no, photo_version, superseded_reason, generated_at
  from admit_cards where candidate_id = (select candidate_id from admit_cards where version = 2 order by issued_at desc limit 1)
 order by version;

---------------------------------------------------------------------------------------------------------------------
-- DATABASE: evaluation
---------------------------------------------------------------------------------------------------------------------

-- Invariant 4 VIOLATIONS: the same image stored twice (sha256 is unique, so this must be empty).
select sha256, count(*) from sheets group by sha256 having count(*) > 1;

-- Invariant 4 VIOLATIONS: a sheet scored more than once against the same key version.
select sheet_id, key_version, count(*) from scores group by sheet_id, key_version having count(*) > 1;

-- Invariant 4 VIOLATIONS: a manifest line marked received whose sheet is not held.
select i.hub_id, i.batch_id, i.sheet_ref from batch_items i
 where i.received_at is not null and not exists (select 1 from sheets s where s.sha256 = i.sha256) limit 50;

-- Invariant 4 (scenario 15) VIOLATIONS: a sheet of a candidate marked absent that is still counted.
select s.id, s.candidate_id, s.status from sheets s
  join attendance a on a.cycle_id = s.cycle_id and a.candidate_id = s.candidate_id and a.shift = s.shift
 where a.status = 'absent' and s.status = 'read' limit 50;

-- Invariant 5 VIOLATIONS: a score whose image hash does not match its sheet.
select x.sheet_id from scores x join sheets s on s.id = x.sheet_id where x.sheet_sha256 <> s.sha256 limit 50;

-- Invariant 5 VIOLATIONS: a normalised mark that cannot be traced to a score with its key version.
select m.cycle_id, m.candidate_id, m.norm_version from normalised_marks m
 where not exists (select 1 from scores x where x.sheet_id = m.sheet_id and x.key_version = m.key_version) limit 50;

-- LOOK: the review queue and quarantine (scenarios 8 and 16).
select cycle_id, status, count(*) from sheets where status in ('needs_review', 'quarantined', 'flagged_absent', 'conflict')
 group by cycle_id, status order by cycle_id desc limit 30;

---------------------------------------------------------------------------------------------------------------------
-- DATABASE: results
---------------------------------------------------------------------------------------------------------------------

-- Invariant 6 VIOLATIONS: a revision published before its announced minute.
select cycle_id, revision, publish_at, published_at from revisions where published_at < publish_at;

-- Invariant 7 VIOLATIONS: a correction (revision 2+) without a reason, or with no recorded changes count.
select cycle_id, revision, reason, changed from revisions where revision > 1 and (length(trim(reason)) < 10 or changed is null);

-- Invariant 7 VIOLATIONS: a cycle with two live revisions at once.
select cycle_id, count(*) from revisions where status = 'published' group by cycle_id having count(*) > 1;

-- Merit order VIOLATIONS (normalised desc, then fewer wrong, then earlier date of birth).
select a.cycle_id, a.revision, a.rank, b.rank as next_rank from revision_rows a
  join revision_rows b on b.cycle_id = a.cycle_id and b.revision = a.revision and b.rank = a.rank + 1
 where a.normalised_centi < b.normalised_centi
    or (a.normalised_centi = b.normalised_centi and a.wrong > b.wrong)
    or (a.normalised_centi = b.normalised_centi and a.wrong = b.wrong and a.date_of_birth > b.date_of_birth)
 limit 50;

-- LOOK: every revision of the demo cycle.
select revision, status, reason, publish_at, published_at, rows, changed, left(hash, 16) as hash
  from revisions where cycle_id = 'demo-2027' order by revision;

---------------------------------------------------------------------------------------------------------------------
-- DATABASE: notification
---------------------------------------------------------------------------------------------------------------------

-- Invariant 9 VIOLATIONS: the same notification sent twice on one channel (primary key makes this impossible).
select notification_id, channel, count(*) from deliveries group by notification_id, channel having count(*) > 1;

-- Invariant 9 VIOLATIONS: a candidate notified twice about the same news.
select candidate_id, key, count(*) from notifications group by candidate_id, key having count(*) > 1;

-- Invariant 9 LOOK: notifications not reached on either channel (each must be followed up).
select cycle_id, count(*) from notifications where status = 'unreached' group by cycle_id;

-- Department sequences VIOLATIONS: a gap in a department's message numbers.
select cycle_id, department_code, max(seq) as last_seq, count(*) as messages
  from department_messages group by cycle_id, department_code having max(seq) <> count(*);

-- LOOK: SMS and WhatsApp split for the latest scenario 13 campaign.
select n.primary_channel, d.channel, d.status, count(*) from notifications n join deliveries d on d.notification_id = n.id
 where n.cycle_id = (select cycle_id from notifications where cycle_id like 's13-%' order by created_at desc limit 1)
 group by 1, 2, 3 order by 1, 2, 3;
