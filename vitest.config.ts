import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The property tests are heavy, so leave some cores free. The long timeout is for small CI machines.
export default defineConfig({
  test: { testTimeout: 240_000, hookTimeout: 120_000, maxConcurrency: 4, maxWorkers: Math.max(2, Math.min(8, availableParallelism() - 2)), include: ["test/**/*.test.ts"] },
});
