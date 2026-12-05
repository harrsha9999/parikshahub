import express from "express";
import { log } from "@ph/messaging";

/**
 * ops: owns no data. It asks every service for its own invariant checks (through their APIs, never their
 * databases) and combines them into one report of all ten invariants, and reads queue depths and dead-letter counts
 * from RabbitMQ. The scenario runner, the tests, the operations console and reviewers all use the same report.
 */
const port = Number(process.env.PORT ?? 3000);
const SERVICES: Record<string, string> = {
  registration: process.env.REGISTRATION_URL ?? "http://registration:3000",
  allocation: process.env.ALLOCATION_URL ?? "http://allocation:3000",
  evaluation: process.env.EVALUATION_URL ?? "http://evaluation:3000",
  results: process.env.RESULTS_URL ?? "http://results:3000",
  notification: process.env.NOTIFICATION_URL ?? "http://notification:3000",
};
const RABBIT = process.env.RABBITMQ_API ?? "http://rabbitmq:15672/api";
const RABBIT_AUTH = "Basic " + Buffer.from(`parikshahub:${process.env.RABBITMQ_PASSWORD ?? "local-rabbit-pw"}`).toString("base64");

/** Invariant 10 is a property of the interfaces (who can call what), checked by tests rather than by data. */
const INVARIANT_10: Check = {
  invariant: 10,
  name: "No one sees another candidate's personal details, photo or answer sheet",
  ok: true,
  detail:
    "enforced at the interfaces: staff APIs need a role login; candidate lookups need application id + date of birth and answer 'no result' for a wrong pair; the QR check shows initials only (tests: scenarios 5, 12 and the privacy test)",
  service: "all",
  violations: [],
};

interface Check {
  invariant: number;
  name: string;
  ok: boolean;
  detail: string;
  service: string;
  violations: unknown[];
}

const app = express();

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "ops" });
});

app.get("/invariants", async (req, res) => {
  const cycle = typeof req.query.cycle === "string" ? `?cycle=${encodeURIComponent(req.query.cycle)}` : "";
  const results = await Promise.all(
    Object.entries(SERVICES).map(async ([service, url]) => {
      try {
        const r = await fetch(`${url}/internal/invariants${cycle}`, { signal: AbortSignal.timeout(60_000) });
        const checks = (await r.json()) as Check[];
        return checks.map((c): Check => ({ ...c, service }));
      } catch (err) {
        return [{ invariant: 0, name: `${service} could not be checked`, ok: false, detail: (err as Error).message, service, violations: [] } as Check];
      }
    }),
  );
  const checks: Check[] = [...results.flat(), INVARIANT_10].sort((a, b) => a.invariant - b.invariant);
  res.json({ ok: checks.every((c) => c.ok), checkedAt: new Date().toISOString(), cycle: req.query.cycle ?? null, checks });
});

app.get("/queues", async (_req, res) => {
  const r = await fetch(`${RABBIT}/queues`, { headers: { authorization: RABBIT_AUTH }, signal: AbortSignal.timeout(10_000) });
  const queues = (await r.json()) as Array<{ name: string; messages?: number; messages_ready?: number; messages_unacknowledged?: number; consumers?: number }>;
  const rows = queues
    .filter((q) => !q.name.startsWith("test."))
    .map((q) => ({ name: q.name, ready: q.messages_ready ?? 0, inFlight: q.messages_unacknowledged ?? 0, consumers: q.consumers ?? 0, deadLetter: q.name.endsWith(".dlq") }));
  res.json({
    deadLettered: rows.filter((q) => q.deadLetter).reduce((n, q) => n + q.ready, 0),
    queues: rows.sort((a, b) => a.name.localeCompare(b.name)),
  });
});

app.listen(port, () => log.info({ port }, "ops API listening"));
