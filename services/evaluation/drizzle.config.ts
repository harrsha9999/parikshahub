import { defineConfig } from "drizzle-kit";

// Generates this service's migrations from src/schema.ts. Run: npm run db:generate --workspace @ph/evaluation
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
