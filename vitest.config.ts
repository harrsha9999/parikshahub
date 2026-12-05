import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "services/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // Integration tests talk to real Postgres and RabbitMQ and wait for retries, so allow time.
    testTimeout: 60_000,
    // Scenario files kill, stop and restart shared containers (scenario 12 stops results), so files run one at a
    // time: in parallel, one file's fault injection breaks another file's requests.
    fileParallelism: false,
    hookTimeout: 60_000,
  },
});
