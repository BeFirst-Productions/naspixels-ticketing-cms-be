import { defineConfig } from "vitest/config";

// testTimeout: on a Neon branch (TEST_DATABASE_URL) every query is a network round trip
export default defineConfig({ test: { globalSetup: "./test/setup.ts", hookTimeout: 120_000, testTimeout: 60_000 } });
