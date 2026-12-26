import { defineConfig } from "drizzle-kit";

// Backend/.env; variables already set in the shell win
try { process.loadEnvFile("../.env"); } catch {}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/schema.ts",
  out: "./migrations",
  casing: "snake_case",
  // migrations run as the owner on Neon's direct (non-pooled) endpoint
  dbCredentials: { url: process.env.DATABASE_URL_MIGRATE ?? "" },
  strict: true,
});
