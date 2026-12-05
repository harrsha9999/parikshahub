import express from "express";
import { log } from "@ph/messaging";
import { gatewayRouter } from "./gateway.js";
import { hubRouter } from "./hub.js";

/**
 * All external parties ParikshaHub talks to, faked in one process to save memory: the payment gateway now;
 * the SMS vendor, WhatsApp vendor, scanning hub and department endpoint join later. Each lives under its own path
 * and has its own fault switches.
 */
const port = Number(process.env.PORT ?? 4000);
const app = express();
app.use(express.json({ limit: "20mb" }));

app.use(
  "/gateway",
  gatewayRouter({
    callbackUrl: process.env.GATEWAY_CALLBACK_URL ?? "http://registration:3000/payments/gateway-callback",
    secret: process.env.GATEWAY_SECRET ?? "local-gateway-secret",
  }),
);

app.use("/hub", hubRouter(process.env.EVALUATION_URL ?? "http://evaluation:3000"));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.listen(port, () => log.info({ port }, "simulators listening"));
