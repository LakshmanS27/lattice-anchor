import { defineConfig } from "vitest/config";

export default defineConfig({ test: { testTimeout: 60_000, maxConcurrency: 4, include: ["test/**/*.test.ts"] } });
