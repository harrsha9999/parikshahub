import { defineConfig } from "drizzle-kit";

// Generates this service's migrations from src/schema.ts. Outbox and inbox come from @ph/messaging's own migration,
// so they are filtered out here.
// Run: npm run db:generate --workspace @ph/registration
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
  tablesFilter: ["!outbox", "!inbox"],
});
