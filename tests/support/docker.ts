import { existsSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";

/**
 * Minimal Docker Engine API client over its unix socket, so scenario tests can kill and restart a container
 * (the same thing `docker kill` / `docker start` do). Works inside the tests container (socket mounted) and on a
 * laptop (Docker Desktop or Colima).
 */
function socketPath(): string {
  const candidates = [
    process.env.DOCKER_SOCKET,
    process.env.DOCKER_HOST?.startsWith("unix://") ? process.env.DOCKER_HOST.slice(7) : undefined,
    `${homedir()}/.colima/default/docker.sock`,
    "/var/run/docker.sock",
  ];
  const found = candidates.find((p): p is string => Boolean(p) && existsSync(p!));
  if (!found) throw new Error("no Docker socket found; set DOCKER_SOCKET");
  return found;
}

function call(method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketPath(), path, method }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data ? safeJson(data) : null }));
    });
    req.on("error", reject);
    req.end();
  });
}

const safeJson = (s: string) => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

export const COMPOSE_PROJECT = process.env.COMPOSE_PROJECT_NAME ?? "parikshahub";
export const containerName = (service: string, index = 1) => `${COMPOSE_PROJECT}-${service}-${index}`;

/** SIGKILL: no cleanup, like pulling the plug. */
export async function killContainer(name: string): Promise<void> {
  const res = await call("POST", `/containers/${name}/kill?signal=SIGKILL`);
  if (res.status !== 204) throw new Error(`kill ${name}: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function startContainer(name: string): Promise<void> {
  const res = await call("POST", `/containers/${name}/start`);
  if (res.status !== 204 && res.status !== 304) throw new Error(`start ${name}: ${res.status} ${JSON.stringify(res.body)}`);
}

/** Polite stop (SIGTERM, then SIGKILL after the timeout), like `docker stop`. */
export async function stopContainer(name: string): Promise<void> {
  const res = await call("POST", `/containers/${name}/stop?t=5`);
  if (res.status !== 204 && res.status !== 304) throw new Error(`stop ${name}: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function isRunning(name: string): Promise<boolean> {
  const res = await call("GET", `/containers/${name}/json`);
  return Boolean(res.body?.State?.Running);
}
