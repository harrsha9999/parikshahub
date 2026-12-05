/**
 * Publish the demo exam schedule for an existing exam and re-issue its admit cards in the current layout (old cards
 * then show INVALID). Through the public gateway with the operator login, like a member of staff would:
 *
 *   node scenarios/publish-demo-schedule.mjs https://20-219-78-87.sslip.io demo-2027
 */
import { DEMO_SCHEDULE } from "./demo-schedule.mjs";

const [base = "http://localhost:8080", cycle = "demo-2027"] = process.argv.slice(2);
const auth = "Basic " + Buffer.from(`operator:${process.env.OPERATOR_PASSWORD ?? "ph-operator-demo"}`).toString("base64");
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}
console.log("schedule:", await call("PUT", `/api/registration/cycles/${cycle}/schedule`, DEMO_SCHEDULE));
// Give the cycle.scheduled event a moment to reach allocation before the cards are drawn.
await new Promise((r) => setTimeout(r, 3000));
console.log("cards:", await call("POST", `/api/allocation/cycles/${cycle}/admit-cards/reissue`, { reason: "exam schedule published; new card layout" }));
