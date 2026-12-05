import express from "express";
import { log } from "@ph/messaging";
import { gatewayRouter } from "./gateway.js";
import { hubRouter } from "./hub.js";
import { departmentRouter, smsRouter, whatsappRouter } from "./messaging-vendors.js";

/**
 * All external parties ParikshaHub talks to, faked in one process to save memory: payment gateway, scanning hub,
 * SMS vendor, WhatsApp vendor and department endpoints. Each lives under its own path with its own fault switches.
 */
const port = Number(process.env.PORT ?? 4000);
const app = express();
const notificationUrl = process.env.NOTIFICATION_URL ?? "http://notification:3000";

// Mounted BEFORE the JSON parser: a department must verify the signature over the exact bytes it received, so its
// webhook route reads the raw body itself. (Parsing first and re-serialising would not reproduce the bytes.)
app.use("/department", departmentRouter(`${notificationUrl}/departments/public-key`));

app.use(express.json({ limit: "20mb" }));

app.use(
  "/gateway",
  gatewayRouter({
    callbackUrl: process.env.GATEWAY_CALLBACK_URL ?? "http://registration:3000/payments/gateway-callback",
    secret: process.env.GATEWAY_SECRET ?? "local-gateway-secret",
  }),
);
app.use("/hub", hubRouter(process.env.EVALUATION_URL ?? "http://evaluation:3000"));
app.use("/sms", smsRouter(`${notificationUrl}/receipts/sms`));
app.use("/whatsapp", whatsappRouter(`${notificationUrl}/receipts/whatsapp`));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.listen(port, () => log.info({ port }, "simulators listening"));
