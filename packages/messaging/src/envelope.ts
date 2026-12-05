import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Clock } from "@ph/clock";

/**
 * Every message in ParikshaHub (an event such as payment.succeeded, or a job such as "generate this admit card")
 * travels inside this envelope. The fields outside `data` are what make delivery safe:
 *
 * - id: unique per message. The inbox uses it to recognise a duplicate delivery.
 * - type + version: what happened, and which shape `data` has. Consumers accept versions they know (scenario 17).
 * - traceId: one id for a whole chain of work across services; causationId: the message that caused this one.
 * - cycleId: the exam cycle, so scenario runs never mix with demo data.
 * - aggregateId + aggregateVersion: what the message is about, and that thing's change number, so a consumer can
 *   ignore a late message that is older than what it already knows.
 */
export const envelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, "type looks like domain.event_name"),
  version: z.int().positive(),
  occurredAt: z.iso.datetime(),
  traceId: z.string().min(1),
  causationId: z.string().nullable(),
  cycleId: z.string().min(1),
  aggregateId: z.string().min(1),
  aggregateVersion: z.int().nonnegative(),
  data: z.unknown(),
});

export type Envelope<T = unknown> = Omit<z.infer<typeof envelopeSchema>, "data"> & { data: T };

export interface NewMessage<T> {
  type: string;
  version?: number;
  cycleId: string;
  aggregateId: string;
  aggregateVersion?: number;
  data: T;
}

/** What a message inherits from the work that caused it, so traces and causes stay connected. */
export interface Cause {
  traceId: string;
  causationId: string | null;
}

/** Start a brand-new trace, for work that begins outside the system (an HTTP request, a scheduled job). */
export function newCause(traceId: string = randomUUID()): Cause {
  return { traceId, causationId: null };
}

/** The cause to pass on when handling `message` produces new messages. */
export function causedBy(message: Pick<Envelope, "id" | "traceId">): Cause {
  return { traceId: message.traceId, causationId: message.id };
}

/**
 * Build a message. It is checked against the envelope rules here, so a malformed message fails at once in the
 * service that made it (where the bug is), instead of turning up later in another service's dead-letter queue.
 */
export function createEnvelope<T>(message: NewMessage<T>, cause: Cause, clock: Clock): Envelope<T> {
  const envelope: Envelope<T> = {
    id: randomUUID(),
    type: message.type,
    version: message.version ?? 1,
    occurredAt: clock.now().toISOString(),
    traceId: cause.traceId,
    causationId: cause.causationId,
    cycleId: message.cycleId,
    aggregateId: message.aggregateId,
    aggregateVersion: message.aggregateVersion ?? 0,
    data: message.data,
  };
  envelopeSchema.parse(envelope);
  return envelope;
}

/** Parse raw bytes from the broker. Throws if the envelope itself is malformed (the data is checked by handlers). */
export function parseEnvelope(raw: Buffer | string): Envelope {
  const json: unknown = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
  return envelopeSchema.parse(json) as Envelope;
}
