import { defineConfig } from "vitest/config";

// the database package's setup: TEST_DATABASE_URL, or an in-memory Postgres with every migration applied.
// PGlite runs one transaction at a time, so files that share it run one after another.
// testTimeout: on a Neon branch (TEST_DATABASE_URL) every query is a network round trip
export default defineConfig({ test: { globalSetup: "../db/test/setup.ts", hookTimeout: 120_000, testTimeout: 60_000, fileParallelism: false } });
