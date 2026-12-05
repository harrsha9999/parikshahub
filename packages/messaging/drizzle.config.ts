import { defineConfig } from "drizzle-kit";

// Generates the SQL migration for the outbox and inbox tables from src/schema.ts.
// Run: npm run db:generate --workspace @ph/messaging
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
