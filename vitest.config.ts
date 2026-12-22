import { defineConfig } from "vitest/config";

export default defineConfig({
  // Postgres runs share one database, so test files must not overlap there.
  test: { include: ["test/**/*.test.ts"], fileParallelism: !process.env.TEST_DATABASE_URL },
});
