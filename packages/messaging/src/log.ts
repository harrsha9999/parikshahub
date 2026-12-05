import { AsyncLocalStorage } from "node:async_hooks";
import { pino, type Logger } from "pino";

/**
 * Structured JSON logs that always carry the trace id of the work in progress.
 *
 * The brief: "Every request, job and event can be traced across services from a single ID." Each HTTP request and
 * each consumed message runs inside `withTrace(...)`; every log line written during it, in any function and after
 * any `await`, gets that traceId automatically. Searching all services' logs for one id then shows the whole story.
 */
export interface TraceContext {
  traceId: string;
  /** The message being handled, when there is one. */
  messageId?: string;
}

const traceStore = new AsyncLocalStorage<TraceContext>();

const baseLogger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: process.env.SERVICE_NAME ?? "unknown" },
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin: () => {
    const ctx = traceStore.getStore();
    return ctx ? { ...ctx } : {};
  },
});

export const log: Logger = baseLogger;

/** Run `fn` with this trace context; logs and new messages inside it use the trace id. */
export function withTrace<T>(ctx: TraceContext, fn: () => T): T {
  return traceStore.run(ctx, fn);
}

/** The trace context of the work currently running, if any. */
export function currentTrace(): TraceContext | undefined {
  return traceStore.getStore();
}
