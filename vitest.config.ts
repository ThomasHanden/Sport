import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname) } },
  test: { include: ["app/**/*.test.ts", "lib/**/*.test.ts"], setupFiles: ["./lib/testing/setup.ts"], testTimeout: 30_000 },
});
