import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "services/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // Integration tests talk to real Postgres and RabbitMQ and wait for retries, so allow time.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
