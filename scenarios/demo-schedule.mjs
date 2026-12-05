/** Demo schedule: dates a few weeks after the seed runs, so the demo always looks current. */
const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
export const DEMO_SCHEDULE = {
  examName: "Combined Recruitment Examination 2027",
  shifts: [
    { shift: 1, date: day(21), starts: "10:00", ends: "12:30" },
    { shift: 2, date: day(21), starts: "15:00", ends: "17:30" },
    { shift: 3, date: day(22), starts: "10:00", ends: "12:30" },
  ],
  reportingMinutesBefore: 60,
  gateClosesMinutesBefore: 30,
  instructions: [
    "Bring this admit card (printed) and one original photo ID: Aadhaar, voter ID, passport, PAN or driving licence.",
    "Report by the reporting time. The gate closes at the time shown; no candidate is admitted after it.",
    "Mobile phones, calculators, smart watches and any electronic device are not allowed inside the centre.",
    "Use only a blue or black ballpoint pen on the answer sheet. Fill one bubble per question.",
    "A wrong answer costs 0.25 marks. A blank answer costs nothing.",
    "Candidates with a scribe or ground-floor arrangement must bring their supporting certificate.",
    "This card is valid only if its QR code shows VALID for this version on the verification page.",
  ],
  helpdesk: "helpdesk@saptagiri-srb.example (demo), 10:00-17:00 on working days",
};
