import PDFDocument from "pdfkit";
import type { Pool } from "pg";

/**
 * The two documents a candidate can keep: the application as submitted, and the payment receipt. Both are made on
 * request from registration's own records (nothing is stored), after the caller proved who they are.
 */
const ist = (d: Date | string | null) =>
  d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) + " IST" : "-";
const rupees = (paise: number) => `Rs ${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

interface Site { platformName: string; boardName: string }

function pdf(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    build(doc);
    doc.end();
  });
}

function header(doc: PDFKit.PDFDocument, site: Site, title: string, exam: string) {
  doc.font("Helvetica-Bold").fontSize(16).text(site.boardName, { align: "center" });
  doc.font("Helvetica").fontSize(10).fillColor("#555").text(site.platformName, { align: "center" }).fillColor("#000");
  doc.moveDown(0.8).font("Helvetica-Bold").fontSize(14).text(title, { align: "center" });
  doc.font("Helvetica").fontSize(11).text(exam, { align: "center" });
  doc.moveDown(1);
  doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor("#999").stroke().strokeColor("#000");
  doc.moveDown(0.8);
}

function rows(doc: PDFKit.PDFDocument, items: Array<[string, string]>) {
  for (const [k, v] of items) {
    const y = doc.y;
    doc.font("Helvetica").fontSize(10).fillColor("#555").text(k, 48, y, { width: 160 });
    doc.font("Helvetica-Bold").fontSize(11).fillColor("#000").text(v, 215, y, { width: 332 });
    doc.moveDown(0.5);
  }
}

export async function applicationPdf(pool: Pool, applicantId: string, site: Site): Promise<Buffer> {
  const { rows: r } = await pool.query(
    `select a.*, c.name as exam_name, c.fee_paise from applicants a join cycles c on c.id = a.cycle_id where a.id = $1`,
    [applicantId],
  );
  const a = r[0];
  const fee =
    a.fee_status === "paid" ? "Paid" : a.fee_status === "waived" ? "Waived (approved by the board)" : a.waiver_status === "claimed" ? "Due (waiver claimed, being checked)" : "Due";
  return pdf((doc) => {
    header(doc, site, "Application", a.exam_name);
    rows(doc, [
      ["Applicant id", a.id],
      ["Application number", a.application_no],
      ["Applied on", ist(a.applied_at)],
      ["Full name", a.full_name],
      ["Date of birth", String(a.date_of_birth instanceof Date ? a.date_of_birth.toISOString().slice(0, 10) : a.date_of_birth).slice(0, 10)],
      ["Mobile number", a.phone],
      ["District preferences", (a.district_prefs as string[]).map((d, i) => `${i + 1}. ${d}`).join("    ")],
      ["Ground-floor seat", a.needs_ground_floor ? "Yes" : "No"],
      ["Scribe", a.needs_scribe ? "Yes" : "No"],
      ["Fee waiver", a.fee_waiver ? `Claimed (${a.waiver_status ?? "claimed"})` : "Not claimed"],
      ["Exam fee", `${rupees(a.fee_paise)}: ${fee}`],
      ["Photo", a.photo_version > 0 ? `Uploaded (version ${a.photo_version})` : "Not uploaded yet"],
    ]);
    doc.moveDown(1).font("Helvetica-Oblique").fontSize(9).fillColor("#555").text(
      "Keep your applicant id and date of birth: they are needed for your admit card, objections and result. This is a copy of your application, not an admit card.",
    );
    doc.text(`Generated ${ist(new Date())}.`);
  });
}

/** null when nothing has been paid or waived yet. */
export async function receiptPdf(pool: Pool, applicantId: string, site: Site): Promise<Buffer | null> {
  const { rows: ap } = await pool.query(
    `select a.id, a.application_no, a.full_name, a.fee_status, c.name as exam_name from applicants a join cycles c on c.id = a.cycle_id where a.id = $1`,
    [applicantId],
  );
  const a = ap[0];
  const paid = await pool.query(
    `select o.purpose, o.amount_paise, o.gateway_order_id, o.gateway_payment_id, o.id, l.created_at as paid_at
       from payment_orders o
       join ledger_entries l on l.order_id = o.id and l.kind in ('fee_charge', 'objection_charge')
      where o.applicant_id = $1 and o.status = 'paid' order by l.created_at`,
    [applicantId],
  );
  const waiver = await pool.query(`select created_at from ledger_entries where applicant_id = $1 and kind = 'fee_waiver'`, [applicantId]);
  if (!paid.rowCount && !waiver.rowCount) return null;
  const total = paid.rows.reduce((n: number, p: any) => n + p.amount_paise, 0);
  return pdf((doc) => {
    header(doc, site, "Payment receipt", a.exam_name);
    rows(doc, [
      ["Applicant", a.full_name],
      ["Applicant id", a.id],
      ["Application number", a.application_no],
    ]);
    doc.moveDown(0.6);
    for (const p of paid.rows as any[]) {
      doc.font("Helvetica-Bold").fontSize(11).text(p.purpose === "exam_fee" ? "Exam fee" : "Answer key objection fee");
      doc.moveDown(0.3);
      rows(doc, [
        ["Amount", rupees(p.amount_paise)],
        ["Paid on", ist(p.paid_at)],
        ["Our order id", p.id],
        ["Gateway order id", p.gateway_order_id ?? "-"],
        ["Gateway payment id", p.gateway_payment_id ?? "-"],
        ["Status", "Paid and confirmed by the payment gateway"],
      ]);
      doc.moveDown(0.5);
    }
    if (waiver.rowCount) {
      doc.font("Helvetica-Bold").fontSize(11).text("Exam fee waiver");
      doc.moveDown(0.3);
      rows(doc, [["Amount", rupees(0)], ["Approved on", ist(waiver.rows[0].created_at)], ["Status", "Fee waived by the board"]]);
    }
    doc.moveDown(0.5).font("Helvetica-Bold").fontSize(12).text(`Total paid: ${rupees(total)}`);
    doc.moveDown(1).font("Helvetica-Oblique").fontSize(9).fillColor("#555").text(
      "This receipt is generated from the board's payment records. Each payment is charged once; an upheld objection's fee is refunded separately.",
    );
    doc.text(`Generated ${ist(new Date())}.`);
  });
}
