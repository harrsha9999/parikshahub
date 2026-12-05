// Load test of result lookups (the result-day hot path), through Caddy, against the read model.
//   docker compose run --rm load                         (demo cycle, local stack)
//   BASE=https://<host> CYCLE=demo-2027 k6 run load/results-lookup.js
// Steps the arrival rate up (100, 250, 500, 1000, 2000 lookups/s, 20 s each) and reports p95 and errors per step,
// so the point where the system starts to struggle is visible.
import http from "k6/http";
import { check } from "k6";
import encoding from "k6/encoding";

const BASE = __ENV.BASE || "http://caddy:80";
const CYCLE = __ENV.CYCLE || "demo-2027";
const REVISION = __ENV.REVISION || "1";
const AUTH = "Basic " + encoding.b64encode(`operator:${__ENV.OPERATOR_PASSWORD || "ph-operator-demo"}`);
const STEPS = [100, 250, 500, 1000, 2000];
const STEP_SECONDS = 20;

const scenarios = {};
const thresholds = {};
STEPS.forEach((rate, i) => {
  const name = `rps_${rate}`;
  scenarios[name] = {
    executor: "constant-arrival-rate",
    rate,
    timeUnit: "1s",
    duration: `${STEP_SECONDS}s`,
    startTime: `${i * (STEP_SECONDS + 5)}s`,
    preAllocatedVUs: Math.min(rate, 400),
    maxVUs: 1500,
    tags: { step: name },
  };
  // Declaring a threshold per step makes k6 report that step's numbers separately.
  thresholds[`http_req_duration{step:${name}}`] = ["p(95)<60000"];
  thresholds[`http_req_failed{step:${name}}`] = ["rate<1"];
  thresholds[`http_reqs{step:${name}}`] = ["count>=0"];
  // Arrivals k6 could not start because every virtual user was still waiting: the clearest sign of overload.
  thresholds[`dropped_iterations{scenario:${name}}`] = ["count>=0"];
});

export const options = { scenarios, thresholds, summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"] };

export function setup() {
  // The candidate list comes from the results service (operator login), as a real load generator would be given.
  // Only candidates with a date of birth can be looked up, so page through the whole revision and keep those.
  const rows = [];
  for (let afterRank = 0; ; ) {
    const res = http.get(`${BASE}/api/results/internal/cycles/${CYCLE}/revisions/${REVISION}/rows?afterRank=${afterRank}&limit=10000`, { headers: { authorization: AUTH } });
    if (res.status !== 200) throw new Error(`cannot load candidates: HTTP ${res.status}`);
    const page = res.json();
    if (page.length === 0) break;
    for (const r of page) if (r.date_of_birth) rows.push({ id: r.candidate_id, dob: String(r.date_of_birth).slice(0, 10) });
    afterRank = page[page.length - 1].rank;
  }
  if (rows.length === 0) throw new Error("no published results with a date of birth; run the seed first");
  return { rows };
}

export default function (data) {
  const r = data.rows[Math.floor(Math.random() * data.rows.length)];
  const res = http.get(`${BASE}/results/${CYCLE}/${r.id}?dob=${r.dob}`, { tags: { name: "result lookup" } });
  check(res, { "result returned": (x) => x.status === 200 });
}

export function handleSummary(data) {
  const lines = ["", "  step   answered   dropped     p50 ms     p95 ms     p99 ms   errors"];
  for (const rate of STEPS) {
    const step = `rps_${rate}`;
    const d = data.metrics[`http_req_duration{step:${step}}`];
    const f = data.metrics[`http_req_failed{step:${step}}`];
    if (!d) continue;
    const v = d.values;
    const answered = data.metrics[`http_reqs{step:${step}}`]?.values.count ?? 0;
    const dropped = data.metrics[`dropped_iterations{scenario:${step}}`]?.values.count ?? 0;
    const ms = (x) => x.toFixed(1).padStart(9);
    lines.push(
      `${String(rate).padStart(5)}/s   ${String(answered).padStart(8)}   ${String(dropped).padStart(7)}  ${ms(v["p(50)"])}  ${ms(v["p(95)"])}  ${ms(v["p(99)"])}   ${((f?.values.rate ?? 0) * 100).toFixed(2)}%`,
    );
  }
  const text = lines.join("\n") + "\n";
  return { stdout: text, "/load/results/summary.txt": text, "/load/results/summary.json": JSON.stringify(data, null, 2) };
}
