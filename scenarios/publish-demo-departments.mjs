/**
 * Give an existing demo exam all 40 departments and publish a new, numbered result revision that explains why
 * (posts are now spread across 40 departments, so department assignments change). Through the public gateway with
 * the operator login, like a member of staff would:
 *
 *   node scenarios/publish-demo-departments.mjs https://20-219-78-87.sslip.io demo-2027
 */
import { demoDepartments } from "./demo-departments.mjs";

const [base = "http://localhost:8080", cycle = "demo-2027"] = process.argv.slice(2);
const auth = "Basic " + Buffer.from(`admin:${process.env.ADMIN_PASSWORD ?? "ph-admin-demo"}`).toString("base64");
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text}`);
  return JSON.parse(text);
}
const hook = (code) => `http://simulators:4000/department/${code}/webhook`;
console.log("departments:", await call("PUT", `/api/results/cycles/${cycle}/departments`, { departments: demoDepartments(hook) }));
console.log(
  "revision:",
  await call("POST", `/api/results/cycles/${cycle}/publications`, {
    publishAt: new Date(Date.now() + 60_000).toISOString(),
    reason: "posts now filled across all 40 departments (was 5 in the first publication)",
  }),
);
