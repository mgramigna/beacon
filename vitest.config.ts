import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: ["packages/api", "packages/domain", "packages/persistence", "packages/www"],
  },
});
